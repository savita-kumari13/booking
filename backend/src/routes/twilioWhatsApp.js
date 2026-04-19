import { Router } from "express";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import twilio from "twilio";
import { OpenAI } from "openai";
import { config } from "../config.js";
import { extractBookingRequest } from "../services/ai/bookingNlu.js";
import { checkAvailability, checkRequestedSlotAvailability } from "../services/scheduler/availabilityService.js";
import { bookAppointment } from "../services/scheduler/bookingService.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const router = Router();
const bookingDoctorKey = config.scheduler.bookingDoctorKey;
const bookingDoctorName = config.scheduler.bookingDoctorName;
const whatsappSessions = new Map();
const openai =
  config.openai.apiKey
    ? new OpenAI({
        apiKey: config.openai.apiKey,
        baseURL: config.openai.baseUrl || undefined
      })
    : null;

function getSession(from) {
  const key = String(from || "unknown");
  let state = whatsappSessions.get(key);
  if (!state) {
    state = {
      patientName: "",
      pendingSlot: null,
      awaitingConfirmation: false,
      awaitingPatientName: false,
      lastRequestedStartISO: "",
      lastSuggestedSlots: [],
      history: []
    };
    whatsappSessions.set(key, state);
  }
  return state;
}

function createMessagingResponse(message) {
  const twiml = new twilio.twiml.MessagingResponse();
  twiml.message(message);
  return twiml;
}

function toLocalDisplay(iso) {
  return dayjs(iso).tz(config.scheduler.timezone).format("dddd, D MMMM [at] h:mm A");
}

function looksLikeDefaultCallerName(name) {
  const normalized = String(name || "").trim().toLowerCase();
  return normalized === "caller" || normalized === "unknown";
}

function isPositive(text) {
  return /\b(yes|y|confirm|book|go ahead|sure|ok|okay|done)\b/i.test(String(text || ""));
}

function isNegative(text) {
  return /\b(no|n|cancel|stop|change|another|different)\b/i.test(String(text || ""));
}

function nearestSlotsText(slots) {
  if (!slots.length) return "";
  return slots.map((slot) => `- ${toLocalDisplay(slot.startISO)}`).join("\n");
}

function isAvailabilityListRequest(text) {
  const normalized = String(text || "").toLowerCase();
  return (
    /\b(available|availability|free|open)\s+(slots?|times?)\b/.test(normalized) ||
    /\b(what|which|show|tell)\b.*\b(available|free|open)\b/.test(normalized) ||
    /\bwhat can i book\b/.test(normalized)
  );
}

function resolveProvider() {
  const explicit = String(config.ai.provider || "auto").toLowerCase();
  if (explicit === "openai" || explicit === "google") return explicit;
  if (config.openai.apiKey) return "openai";
  if (config.googleAi.apiKey) return "google";
  return "none";
}

function extractJsonObject(text) {
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function classifyIntentWithGoogle(prompt) {
  const endpoint = `${config.googleAi.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(config.googleAi.model)}:generateContent?key=${encodeURIComponent(config.googleAi.apiKey)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      generationConfig: { temperature: 0.1 },
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ]
    })
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Intent classify (google) failed: ${response.status} ${text}`);
  }
  const data = await response.json();
  const text = (data.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .map((part) => part?.text || "")
    .join("\n");
  return extractJsonObject(text);
}

async function classifyIntentWithOpenAI(prompt) {
  if (!openai) return null;
  try {
    const response = await openai.responses.create({
      model: config.openai.model,
      input: prompt
    });
    return extractJsonObject(response.output_text || "");
  } catch {
    const completion = await openai.chat.completions.create({
      model: config.openai.model,
      messages: [
        {
          role: "system",
          content: "Return strict JSON only."
        },
        { role: "user", content: prompt }
      ],
      temperature: 0.1
    });
    return extractJsonObject(completion.choices?.[0]?.message?.content || "");
  }
}

function fallbackIntent(message) {
  const text = String(message || "").toLowerCase();
  if (isPositive(text)) return { intent: "confirm" };
  if (isNegative(text)) return { intent: "change" };
  if (/\b(hello|hi|hey)\b/.test(text) || /^h+$/i.test(text.trim())) return { intent: "greeting" };
  if (/\b(book|reserve|schedule)\b/.test(text)) return { intent: "book_pending" };
  if (isAvailabilityListRequest(text)) return { intent: "list_slots" };
  if (/\b(thanks|thank you)\b/.test(text)) return { intent: "gratitude" };
  return { intent: "unknown" };
}

async function decideWhatsappIntent(message, session) {
  const prompt = `You are an intent classifier for a WhatsApp appointment assistant.
Return strict JSON only with keys:
- intent: one of ["check_time","list_slots","book_pending","confirm","change","provide_name","greeting","gratitude","unknown"]
- confidence: number 0..1

Session state:
${JSON.stringify(
  {
    hasPatientName: Boolean(session.patientName),
    hasPendingSlot: Boolean(session.pendingSlot),
    awaitingConfirmation: session.awaitingConfirmation,
    awaitingPatientName: session.awaitingPatientName,
    lastRequestedStartISO: session.lastRequestedStartISO,
    recentHistory: session.history.slice(-4)
  },
  null,
  2
)}

User message:
"${message}"`;

  try {
    const provider = resolveProvider();
    const parsed =
      provider === "google"
        ? await classifyIntentWithGoogle(prompt)
        : provider === "openai"
          ? await classifyIntentWithOpenAI(prompt)
          : null;
    if (parsed?.intent) return parsed;
  } catch {
    // Fall through to regex-based fallback.
  }
  return fallbackIntent(message);
}

function inferReferenceStartFromText(text) {
  const normalized = String(text || "").toLowerCase();
  const now = dayjs().tz(config.scheduler.timezone);
  if (normalized.includes("tomorrow")) {
    return now.add(1, "day").hour(9).minute(0).second(0).millisecond(0).toISOString();
  }
  if (normalized.includes("today")) {
    return now.hour(9).minute(0).second(0).millisecond(0).toISOString();
  }
  return "";
}

async function suggestSlotsAround(referenceStartISO) {
  const base = referenceStartISO
    ? dayjs(referenceStartISO).tz(config.scheduler.timezone)
    : dayjs().tz(config.scheduler.timezone);
  const primaryAvailability = await checkAvailability(bookingDoctorKey, {
    startISO: base.startOf("day").toISOString(),
    endISO: base.add(2, "day").endOf("day").toISOString(),
    timezone: config.scheduler.timezone
  });

  let slots = [...primaryAvailability.slots];
  if (!slots.length) {
    // Fallback to a wider window so bot stays helpful instead of repeating generic prompts.
    const expanded = await checkAvailability(bookingDoctorKey, {
      startISO: base.startOf("day").toISOString(),
      endISO: base.add(7, "day").endOf("day").toISOString(),
      timezone: config.scheduler.timezone
    });
    slots = [...expanded.slots];
  }

  const requestedMs = base.valueOf();
  return slots
    .sort((a, b) => {
      const aDelta = Math.abs(dayjs(a.startISO).valueOf() - requestedMs);
      const bDelta = Math.abs(dayjs(b.startISO).valueOf() - requestedMs);
      return aDelta - bDelta;
    })
    .slice(0, 5)
    .sort((a, b) => dayjs(a.startISO).valueOf() - dayjs(b.startISO).valueOf());
}

async function suggestNextOpenSlots() {
  const base = dayjs().tz(config.scheduler.timezone);
  const availability = await checkAvailability(bookingDoctorKey, {
    startISO: base.startOf("day").toISOString(),
    endISO: base.add(10, "day").endOf("day").toISOString(),
    timezone: config.scheduler.timezone
  });
  return [...availability.slots]
    .sort((a, b) => dayjs(a.startISO).valueOf() - dayjs(b.startISO).valueOf())
    .slice(0, 5);
}

function clearBookingState(session) {
  session.pendingSlot = null;
  session.awaitingConfirmation = false;
  session.awaitingPatientName = false;
}

function rememberExchange(session, role, text) {
  session.history.push({ role, text, at: Date.now() });
  if (session.history.length > 12) {
    session.history = session.history.slice(-12);
  }
}

router.post("/whatsapp", async (req, res) => {
  const from = req.body.From || "";
  const text = String(req.body.Body || "").trim();
  const session = getSession(from);

  try {
    if (text) rememberExchange(session, "user", text);

    if (!text) {
      const twiml = createMessagingResponse(
        `Hi! I can help book appointments for ${bookingDoctorName}. Please send your preferred date and time (example: "tomorrow 11 am").`
      );
      rememberExchange(session, "assistant", "Asked for preferred date/time.");
      return res.type("text/xml").send(twiml.toString());
    }

    const intentDecision = await decideWhatsappIntent(text, session);
    if (session.awaitingPatientName && session.pendingSlot && !looksLikeDefaultCallerName(text)) {
      session.patientName = text;
      session.awaitingPatientName = false;
      session.awaitingConfirmation = true;
      const twiml = createMessagingResponse(
        `Thanks, ${session.patientName}. Reply YES to confirm booking for ${toLocalDisplay(session.pendingSlot.startISO)}.`
      );
      rememberExchange(session, "assistant", "Captured patient name and asked confirmation.");
      return res.type("text/xml").send(twiml.toString());
    }

    if (session.awaitingConfirmation && session.pendingSlot) {
      if (isPositive(text)) {
        const patientName = session.patientName || "Caller";
        const result = await bookAppointment(
          bookingDoctorKey,
          session.pendingSlot.startISO,
          session.pendingSlot.endISO,
          patientName
        );
        clearBookingState(session);
        const twiml = createMessagingResponse(
          `Confirmed. Appointment booked for ${patientName} on ${toLocalDisplay(result.startISO)} with ${bookingDoctorName}.`
        );
        rememberExchange(session, "assistant", "Booking confirmed.");
        return res.type("text/xml").send(twiml.toString());
      }
      if (isNegative(text)) {
        clearBookingState(session);
        const twiml = createMessagingResponse("No problem. Share another preferred date/time and I will check it.");
        rememberExchange(session, "assistant", "Cleared pending booking on change request.");
        return res.type("text/xml").send(twiml.toString());
      }
    }

    const parsed = await extractBookingRequest(text, config.scheduler.timezone);
    if (parsed?.patientName && !looksLikeDefaultCallerName(parsed.patientName)) {
      session.patientName = parsed.patientName;
    }

    const requestedStartISO = parsed?.requestedStartISO || "";
    const shouldList =
      !requestedStartISO &&
      (isAvailabilityListRequest(text) || ["list_slots", "greeting", "unknown", "gratitude"].includes(intentDecision.intent));
    if (shouldList) {
      const fallbackStart =
        inferReferenceStartFromText(text) || session.lastRequestedStartISO || dayjs().tz(config.scheduler.timezone).toISOString();
      let topSlots = await suggestSlotsAround(fallbackStart);
      if (!topSlots.length && session.lastSuggestedSlots.length) {
        topSlots = session.lastSuggestedSlots;
      }
      if (!topSlots.length) {
        topSlots = await suggestNextOpenSlots();
      }
      session.lastSuggestedSlots = topSlots;

      if (!topSlots.length) {
        const twiml = createMessagingResponse(
          `I could not find open slots right now. Please share a specific date/time and I will recheck instantly.`
        );
        rememberExchange(session, "assistant", "No available slots found.");
        return res.type("text/xml").send(twiml.toString());
      }

      const twiml = createMessagingResponse(
        `Hi, this is ${bookingDoctorName}'s assistant. Here are available slots:\n${nearestSlotsText(topSlots)}\n\nReply with one preferred time (for example: "tomorrow 11 am").`
      );
      rememberExchange(session, "assistant", "Listed available slots.");
      return res.type("text/xml").send(twiml.toString());
    }

    if (!requestedStartISO && intentDecision.intent === "book_pending" && session.pendingSlot) {
      if (!session.patientName) {
        session.awaitingPatientName = true;
        const twiml = createMessagingResponse(
          `Sure. I can book ${toLocalDisplay(session.pendingSlot.startISO)}. Please share patient name first.`
        );
        rememberExchange(session, "assistant", "Asked patient name before booking.");
        return res.type("text/xml").send(twiml.toString());
      }
      session.awaitingConfirmation = true;
      const twiml = createMessagingResponse(
        `I can book ${toLocalDisplay(session.pendingSlot.startISO)} for ${session.patientName}. Reply YES to confirm.`
      );
      rememberExchange(session, "assistant", "Asked final booking confirmation.");
      return res.type("text/xml").send(twiml.toString());
    }

    if (!requestedStartISO) {
      const twiml = createMessagingResponse(
        `I can help with that. Tell me your preferred date and time (example: "today 4 pm"), or ask "what slots are available tomorrow".`
      );
      rememberExchange(session, "assistant", "Asked clarifying date/time.");
      return res.type("text/xml").send(twiml.toString());
    }
    session.lastRequestedStartISO = requestedStartISO;

    const requested = await checkRequestedSlotAvailability(
      bookingDoctorKey,
      requestedStartISO,
      config.scheduler.timezone
    );

    if (requested.available) {
      session.pendingSlot = { startISO: requested.startISO, endISO: requested.endISO };
      session.awaitingConfirmation = false;
      session.awaitingPatientName = !session.patientName;

      if (session.awaitingPatientName) {
        const twiml = createMessagingResponse(
          `${toLocalDisplay(requested.startISO)} is available. Please share patient name to continue booking.`
        );
        rememberExchange(session, "assistant", "Asked patient name for available slot.");
        return res.type("text/xml").send(twiml.toString());
      }

      session.awaitingConfirmation = true;
      const twiml = createMessagingResponse(
        `${toLocalDisplay(requested.startISO)} is available. Reply YES to book for ${session.patientName}, or send another time.`
      );
      rememberExchange(session, "assistant", "Asked confirmation for available slot.");
      return res.type("text/xml").send(twiml.toString());
    }

    let topSlots = await suggestSlotsAround(requestedStartISO);
    if (!topSlots.length && session.lastSuggestedSlots.length) {
      topSlots = session.lastSuggestedSlots;
    }
    if (!topSlots.length) {
      topSlots = await suggestNextOpenSlots();
    }
    session.lastSuggestedSlots = topSlots;

    if (!topSlots.length) {
      const twiml = createMessagingResponse(
        `That time is unavailable and I could not find nearby openings yet. You can ask "what slots are available tomorrow" or share another specific time.`
      );
      rememberExchange(session, "assistant", "Unavailable time with no nearby fallback.");
      return res.type("text/xml").send(twiml.toString());
    }

    const reasonText =
      requested.reason === "outside_working_hours"
        ? "That time is outside clinic hours."
        : requested.reason === "past"
          ? "That time is in the past."
          : "That time is unavailable.";
    const twiml = createMessagingResponse(
      `${reasonText}\nNearby options:\n${nearestSlotsText(topSlots)}\n\nReply with one of these times to continue.`
    );
    rememberExchange(session, "assistant", "Shared nearby alternatives.");
    return res.type("text/xml").send(twiml.toString());
  } catch (error) {
    console.error("WhatsApp booking webhook failed:", error?.message || error);
    const twiml = createMessagingResponse("I hit an error while checking the calendar. Please try again shortly.");
    rememberExchange(session, "assistant", "Reported transient error.");
    return res.type("text/xml").send(twiml.toString());
  }
});

export default router;
