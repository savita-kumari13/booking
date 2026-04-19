import { Router } from "express";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import twilio from "twilio";
import { config } from "../config.js";
import { extractBookingRequest } from "../services/ai/bookingNlu.js";
import { checkAvailability, checkRequestedSlotAvailability } from "../services/scheduler/availabilityService.js";
import { bookAppointment } from "../services/scheduler/bookingService.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const router = Router();
const sessions = new Map();
const intakeSessions = new Map();
const pendingTranscripts = new Map();
const pendingBookingConfirmations = new Map();
const bookingDoctorKey = config.scheduler.bookingDoctorKey;
const bookingDoctorName = config.scheduler.bookingDoctorName;

function toWebSocketBaseUrl(httpBaseUrl) {
  if (httpBaseUrl.startsWith("https://")) {
    return httpBaseUrl.replace(/^https:\/\//, "wss://");
  }
  if (httpBaseUrl.startsWith("http://")) {
    return httpBaseUrl.replace(/^http:\/\//, "ws://");
  }
  return httpBaseUrl;
}

function derivePublicBaseUrl(req) {
  const forwardedProtoRaw = req.headers["x-forwarded-proto"];
  const forwardedHostRaw = req.headers["x-forwarded-host"];
  const hostRaw = req.headers.host;

  const forwardedProto = Array.isArray(forwardedProtoRaw) ? forwardedProtoRaw[0] : forwardedProtoRaw;
  const forwardedHost = Array.isArray(forwardedHostRaw) ? forwardedHostRaw[0] : forwardedHostRaw;
  const host = Array.isArray(hostRaw) ? hostRaw[0] : hostRaw;

  if (forwardedHost) {
    const proto = forwardedProto || "https";
    return `${proto}://${forwardedHost}`;
  }
  if (host) {
    const proto = forwardedProto || "http";
    return `${proto}://${host}`;
  }
  return config.appBaseUrl;
}

function voiceSettings() {
  return { voice: config.twilio.voice, language: config.twilio.language };
}

function gatherResponse(message, actionUrl) {
  const twiml = new twilio.twiml.VoiceResponse();
  const gather = twiml.gather({
    input: ["speech"],
    action: actionUrl,
    method: "POST",
    speechTimeout: "auto",
    language: config.twilio.language,
    bargeIn: true
  });
  gather.say(voiceSettings(), message);
  twiml.redirect({ method: "POST" }, "/twilio/voice");
  return twiml;
}

function acknowledgementThenProcessResponse(message) {
  const twiml = new twilio.twiml.VoiceResponse();
  twiml.say(voiceSettings(), message);
  twiml.redirect({ method: "POST" }, "/twilio/process");
  return twiml;
}

function readChoice(speech) {
  if (!speech) return null;
  const normalized = speech.toLowerCase();
  const mappings = [
    { index: 0, pattern: /\b(1|one|first)\b/ },
    { index: 1, pattern: /\b(2|two|to|too|second)\b/ },
    { index: 2, pattern: /\b(3|three|third)\b/ }
  ];
  const match = mappings.find(({ pattern }) => pattern.test(normalized));
  return match ? match.index : null;
}

function formatSpeechDateTime(startISO) {
  return dayjs(startISO).tz(config.scheduler.timezone).format("dddd, D MMMM [at] h:mm A");
}

function formatHourForSpeech(hour24) {
  const normalized = ((hour24 % 24) + 24) % 24;
  const suffix = normalized >= 12 ? "PM" : "AM";
  const hour12 = normalized % 12 || 12;
  return `${hour12} ${suffix}`;
}

function isPositiveConfirmation(speech) {
  const normalized = String(speech || "").toLowerCase();
  return /\b(yes|confirm|book|go ahead|okay|ok|sure|do it)\b/.test(normalized);
}

function isChangeRequest(speech) {
  const normalized = String(speech || "").toLowerCase();
  return /\b(no|don't|do not|cancel|change|instead|different|another)\b/.test(normalized);
}

function isAvailabilityQuestion(speech) {
  const normalized = String(speech || "").toLowerCase();
  return /\b(available|availability|free|slot|open|what about|is that|is it)\b/.test(normalized);
}

function looksLikeTimeOrDatePhrase(speech) {
  const normalized = String(speech || "").toLowerCase();
  return /\b(today|tomorrow|day after tomorrow|day before tomorrow|am|pm|at|morning|afternoon|evening)\b/.test(normalized) ||
    /\b\d{1,2}:\d{2}\b/.test(normalized) ||
    /\b\d{1,2}(?:st|nd|rd|th)\b/.test(normalized);
}

function isExplicitOptionSelection(speech) {
  const normalized = String(speech || "").toLowerCase();
  if (looksLikeTimeOrDatePhrase(normalized)) {
    return false;
  }
  return /\b(option\s*)?(1|2|3|one|two|three|first|second|third)\b/.test(normalized);
}

router.post("/voice", (req, res) => {
  if (config.twilio.preferRealtimeEntry) {
    const publicBaseUrl = derivePublicBaseUrl(req);
    const twiml = new twilio.twiml.VoiceResponse();
    const connect = twiml.connect();
    connect.stream({
      url: `${toWebSocketBaseUrl(publicBaseUrl)}/twilio/realtime/stream`,
      track: "inbound_track"
    });
    return res.type("text/xml").send(twiml.toString());
  }

  const twiml = gatherResponse(
    `Hello, this is ${bookingDoctorName}'s clinic assistant. Please say your name and preferred appointment date and time.`,
    "/twilio/gather"
  );
  res.type("text/xml").send(twiml.toString());
});

router.post("/gather", async (req, res) => {
  const callSid = req.body.CallSid || `call-${Date.now()}`;
  const transcript = req.body.SpeechResult || "";
  const intake = intakeSessions.get(callSid) || { patientName: "", requestedStartISO: "" };

  if (!transcript.trim()) {
    const message =
      !intake.requestedStartISO
        ? "Sorry, I could not hear you. Please tell me your preferred appointment date and time. You can also share your name."
        : "Sorry, I missed that. Please repeat your preferred appointment date and time.";
    const twiml = gatherResponse(message, "/twilio/gather");
    return res.type("text/xml").send(twiml.toString());
  }

  pendingTranscripts.set(callSid, transcript);
  const twiml = acknowledgementThenProcessResponse("Got it. Please hold for a moment while I check availability.");
  return res.type("text/xml").send(twiml.toString());
});

router.post("/process", async (req, res) => {
  const callSid = req.body.CallSid || `call-${Date.now()}`;
  const transcript = pendingTranscripts.get(callSid) || "";
  const intake = intakeSessions.get(callSid) || { patientName: "", requestedStartISO: "" };

  if (!transcript.trim()) {
    const twiml = gatherResponse("Please repeat your preferred appointment date and time.", "/twilio/gather");
    return res.type("text/xml").send(twiml.toString());
  }

  try {
    const parsed = await extractBookingRequest(transcript, config.scheduler.timezone);
    const mergedPatientName =
      parsed?.patientName && parsed.patientName.trim().toLowerCase() !== "caller"
        ? parsed.patientName.trim()
        : intake.patientName;
    const mergedRequestedStartISO = parsed?.requestedStartISO || intake.requestedStartISO;

    intakeSessions.set(callSid, {
      patientName: mergedPatientName,
      requestedStartISO: mergedRequestedStartISO
    });

    if (!mergedPatientName && !mergedRequestedStartISO) {
      const twiml = gatherResponse(
        "Please tell me your preferred appointment date and time. You can also share your name.",
        "/twilio/gather"
      );
      return res.type("text/xml").send(twiml.toString());
    }
    if (!mergedRequestedStartISO) {
      const twiml = gatherResponse(
        mergedPatientName
          ? `Thanks ${mergedPatientName}. Please tell me your preferred appointment date and time.`
          : "Please tell me your preferred appointment date and time.",
        "/twilio/gather"
      );
      return res.type("text/xml").send(twiml.toString());
    }
    const finalPatientName = mergedPatientName || "Caller";

    const start = dayjs(mergedRequestedStartISO);
    const dateRange = {
      startISO: start.startOf("day").toISOString(),
      endISO: start.add(2, "day").endOf("day").toISOString(),
      timezone: config.scheduler.timezone
    };

    const requestedSlot = await checkRequestedSlotAvailability(
      bookingDoctorKey,
      mergedRequestedStartISO,
      config.scheduler.timezone
    );

    if (requestedSlot.available) {
      pendingBookingConfirmations.set(callSid, {
        patientName: finalPatientName,
        startISO: requestedSlot.startISO,
        endISO: requestedSlot.endISO
      });
      const twiml = gatherResponse(
        `Great news, ${formatSpeechDateTime(requestedSlot.startISO)} is available with ${bookingDoctorName}. Say confirm to book, or say another time if you want to change it.`,
        "/twilio/confirm-available"
      );
      return res.type("text/xml").send(twiml.toString());
    }

    const availability = await checkAvailability(bookingDoctorKey, dateRange);
    const requestedMs = dayjs(mergedRequestedStartISO).valueOf();
    const topSlots = [...availability.slots]
      .sort((a, b) => {
        const aDelta = Math.abs(dayjs(a.startISO).valueOf() - requestedMs);
        const bDelta = Math.abs(dayjs(b.startISO).valueOf() - requestedMs);
        return aDelta - bDelta;
      })
      .slice(0, 3)
      .sort((a, b) => dayjs(a.startISO).valueOf() - dayjs(b.startISO).valueOf());

    if (!topSlots.length) {
      const twiml = gatherResponse(
        `I could not find open slots for ${bookingDoctorName}. Please say another date and time.`,
        "/twilio/gather"
      );
      return res.type("text/xml").send(twiml.toString());
    }

    sessions.set(callSid, {
      doctor: bookingDoctorKey,
      patientName: finalPatientName,
      slots: topSlots,
      requestedStartISO: mergedRequestedStartISO
    });
    intakeSessions.delete(callSid);

    const options = topSlots
      .map((slot, idx) => `option ${idx + 1}, ${formatSpeechDateTime(slot.startISO)}`)
      .join(". ");
    const unavailableReasonMessage = requestedSlot.reason === "outside_working_hours"
      ? `That time is outside clinic hours. ${bookingDoctorName} is available from ${formatHourForSpeech(config.scheduler.workdayStartHour)} to ${formatHourForSpeech(config.scheduler.workdayEndHour)}.`
      : requestedSlot.reason === "past"
        ? "That requested time is already in the past."
        : `Your requested time is not available with ${bookingDoctorName}.`;
    const twiml = gatherResponse(
      `${unavailableReasonMessage} I found these nearby times. ${options}. Say option 1, 2 or 3 to confirm.`,
      "/twilio/confirm"
    );
    return res.type("text/xml").send(twiml.toString());
  } catch (error) {
    console.error("Gather flow failed:", error?.message || error);
    const twiml = new twilio.twiml.VoiceResponse();
    const message = String(error?.message || "").includes("tokens not found")
      ? "Booking system is not ready yet. Please connect Google Calendar first at slash auth slash google."
      : "I had trouble checking the calendar right now. Please try again in a few minutes.";
    twiml.say(voiceSettings(), message);
    return res.type("text/xml").send(twiml.toString());
  } finally {
    pendingTranscripts.delete(callSid);
  }
});

router.post("/confirm-available", async (req, res) => {
  const callSid = req.body.CallSid || "";
  const transcript = req.body.SpeechResult || "";
  const pending = pendingBookingConfirmations.get(callSid);

  if (!pending) {
    const twiml = gatherResponse("Session expired. Please say your preferred appointment time again.", "/twilio/gather");
    return res.type("text/xml").send(twiml.toString());
  }

  if (isPositiveConfirmation(transcript)) {
    try {
      await bookAppointment(bookingDoctorKey, pending.startISO, pending.endISO, pending.patientName);
      pendingBookingConfirmations.delete(callSid);
      intakeSessions.delete(callSid);
      const twiml = new twilio.twiml.VoiceResponse();
      twiml.say(
        voiceSettings(),
        `Done. Your appointment with ${bookingDoctorName} is booked for ${formatSpeechDateTime(pending.startISO)}.`
      );
      return res.type("text/xml").send(twiml.toString());
    } catch (error) {
      console.error("Booking confirmation failed:", error?.message || error);
      const twiml = new twilio.twiml.VoiceResponse();
      twiml.say(voiceSettings(), "I could not complete the booking. Please try again.");
      return res.type("text/xml").send(twiml.toString());
    }
  }

  if (isChangeRequest(transcript)) {
    pendingBookingConfirmations.delete(callSid);
    const intake = intakeSessions.get(callSid) || { patientName: pending.patientName, requestedStartISO: "" };
    intakeSessions.set(callSid, {
      patientName: intake.patientName || pending.patientName,
      requestedStartISO: ""
    });
    pendingTranscripts.set(callSid, transcript);
    const twiml = acknowledgementThenProcessResponse("Okay, I will check your updated preference now.");
    return res.type("text/xml").send(twiml.toString());
  }

  try {
    const parsed = await extractBookingRequest(transcript, config.scheduler.timezone);
    if (parsed?.requestedStartISO) {
      pendingBookingConfirmations.delete(callSid);
      const intake = intakeSessions.get(callSid) || { patientName: pending.patientName, requestedStartISO: "" };
      intakeSessions.set(callSid, {
        patientName: intake.patientName || pending.patientName,
        requestedStartISO: ""
      });
      pendingTranscripts.set(callSid, transcript);
      const twiml = acknowledgementThenProcessResponse("Understood. I will check that time now.");
      return res.type("text/xml").send(twiml.toString());
    }
  } catch {
    // Fall through to guidance prompt below.
  }

  const twiml = gatherResponse(
    `Please say confirm to book ${formatSpeechDateTime(pending.startISO)}, or say another preferred date and time to change.`,
    "/twilio/confirm-available"
  );
  return res.type("text/xml").send(twiml.toString());
});

router.post("/confirm", async (req, res) => {
  const callSid = req.body.CallSid || "";
  const transcript = req.body.SpeechResult || "";
  const session = sessions.get(callSid);

  if (!session) {
    const twiml = gatherResponse("Session expired. Please start again with your preferred time.", "/twilio/gather");
    return res.type("text/xml").send(twiml.toString());
  }

  try {
    const parsed = await extractBookingRequest(transcript, config.scheduler.timezone);
    if (parsed?.requestedStartISO && !isExplicitOptionSelection(transcript)) {
      sessions.delete(callSid);
      const intake = intakeSessions.get(callSid) || { patientName: session.patientName, requestedStartISO: "" };
      intakeSessions.set(callSid, {
        patientName: intake.patientName || session.patientName,
        requestedStartISO: ""
      });
      pendingTranscripts.set(callSid, transcript);
      const twiml = acknowledgementThenProcessResponse("Understood. Let me check that updated time.");
      return res.type("text/xml").send(twiml.toString());
    }
  } catch {
    // Continue with option handling below.
  }

  const choiceIndex = readChoice(transcript);
  if (choiceIndex === null || !session.slots[choiceIndex]) {
    try {
      const parsed = await extractBookingRequest(transcript, config.scheduler.timezone);
      if (parsed?.requestedStartISO) {
        sessions.delete(callSid);
        const intake = intakeSessions.get(callSid) || { patientName: session.patientName, requestedStartISO: "" };
        intakeSessions.set(callSid, {
          patientName: intake.patientName || session.patientName,
          requestedStartISO: ""
        });
        pendingTranscripts.set(callSid, transcript);
        const twiml = acknowledgementThenProcessResponse("Understood. Let me check that updated time.");
        return res.type("text/xml").send(twiml.toString());
      }
    } catch {
      // Fall through to guidance prompt below.
    }

    const options = session.slots
      .map((slot, idx) => `option ${idx + 1}, ${formatSpeechDateTime(slot.startISO)}`)
      .join(". ");
    const unavailableRecap = session.requestedStartISO
      ? `The requested time ${formatSpeechDateTime(session.requestedStartISO)} is not available.`
      : "That requested time is not available.";
    const message = isAvailabilityQuestion(transcript)
      ? `${unavailableRecap} ${options}. Please choose option 1, 2 or 3, or tell me a different time.`
      : `I did not get that. ${options}. Say option 1, 2 or 3, or tell me a different time.`;
    const twiml = gatherResponse(message, "/twilio/confirm");
    return res.type("text/xml").send(twiml.toString());
  }

  const selected = session.slots[choiceIndex];
  try {
    await bookAppointment(session.doctor, selected.startISO, selected.endISO, session.patientName);
    sessions.delete(callSid);

    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say(
      voiceSettings(),
      `Done. Your appointment with ${bookingDoctorName} is booked for ${formatSpeechDateTime(selected.startISO)}. Thank you.`
    );
    res.type("text/xml").send(twiml.toString());
  } catch (error) {
    console.error("Booking failed:", error?.message || error);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say(voiceSettings(), "I could not complete the booking. Please try again later.");
    res.type("text/xml").send(twiml.toString());
  }
});

router.post("/fallback", (_req, res) => {
  const twiml = new twilio.twiml.VoiceResponse();
  twiml.say(voiceSettings(), "Sorry, technical issue. Please call again in some time.");
  res.type("text/xml").send(twiml.toString());
});

export default router;
