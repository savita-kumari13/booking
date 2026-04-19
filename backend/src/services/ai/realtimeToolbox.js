import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { config } from "../../config.js";
import { checkAvailability, checkRequestedSlotAvailability } from "../scheduler/availabilityService.js";
import { bookAppointment } from "../scheduler/bookingService.js";
import { extractBookingRequest } from "./bookingNlu.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const BOOKING_DOCTOR_KEY = config.scheduler.bookingDoctorKey;
const realtimeSessions = new Map();

function getSessionState(sessionId) {
  const key = String(sessionId || "default");
  let state = realtimeSessions.get(key);
  if (!state) {
    state = {
      checkQueue: [],
      pendingBookingSlot: null,
      pendingPatientName: "",
      patientNameLocked: false
    };
    realtimeSessions.set(key, state);
  }
  return state;
}

export function clearRealtimeSession(sessionId) {
  const key = String(sessionId || "default");
  realtimeSessions.delete(key);
}

async function normalizeRequestedStartArg(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const cleaned = raw.replace(/[)\].,!?;:]+$/g, "");

  // If model provides an explicit timezone (Z/+05:30), keep that instant and render in IST.
  // Never reinterpret timezone-explicit timestamps as local wall-time.
  if (/(?:Z|[+\-]\d{2}:\d{2})(?:$|\b)/i.test(cleaned)) {
    const zonedInstant = dayjs(cleaned);
    if (zonedInstant.isValid()) {
      return zonedInstant.tz(config.scheduler.timezone).toISOString();
    }
  }

  // Otherwise treat date+time text as IST wall-time.
  const isoLike = cleaned.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{1,2}):(\d{2})/);
  if (isoLike) {
    const [, datePart, hourPart, minutePart] = isoLike;
    const normalized = dayjs.tz(
      `${datePart}T${String(hourPart).padStart(2, "0")}:${minutePart}:00`,
      config.scheduler.timezone
    );
    if (normalized.isValid()) return normalized.toISOString();
  }

  const direct = dayjs.tz(cleaned, config.scheduler.timezone);
  if (direct.isValid()) {
    return direct.toISOString();
  }
  const parsed = await extractBookingRequest(cleaned, config.scheduler.timezone);
  return parsed?.requestedStartISO || "";
}

export function getRealtimeTools() {
  return [
    {
      type: "function",
      name: "check_slot_queue",
      description:
        "Check one or more requested times. Use mode=add when caller says 'also check'. Use mode=replace when caller changes preference.",
      parameters: {
        type: "object",
        properties: {
          requestedStartISOList: {
            type: "array",
            items: { type: "string" },
            description: "Requested datetimes in ISO format."
          },
          mode: {
            type: "string",
            description: "How to update queue: add or replace."
          }
        },
        required: ["requestedStartISOList"]
      }
    },
    {
      type: "function",
      name: "check_multiple_slots",
      description:
        "Check availability for multiple requested times in one call (for requests like '1 PM or 2 PM').",
      parameters: {
        type: "object",
        properties: {
          requestedStartISOList: {
            type: "array",
            items: { type: "string" },
            description: "List of requested datetimes in ISO format."
          }
        },
        required: ["requestedStartISOList"]
      }
    },
    {
      type: "function",
      name: "check_or_suggest_slot",
      description:
        "Check requested slot first and return availability. If unavailable, return up to 3 nearby alternatives in the same response.",
      parameters: {
        type: "object",
        properties: {
          requestedStartISO: {
            type: "string",
            description: "Requested start datetime in ISO format."
          }
        },
        required: ["requestedStartISO"]
      }
    },
    {
      type: "function",
      name: "check_requested_slot",
      description:
        "Check if a specific requested appointment time is available for the clinic doctor. Always call this before stating availability for any requested time.",
      parameters: {
        type: "object",
        properties: {
          requestedStartISO: {
            type: "string",
            description: "Requested start datetime in ISO format."
          }
        },
        required: ["requestedStartISO"]
      }
    },
    {
      type: "function",
      name: "suggest_nearby_slots",
      description:
        "Suggest up to 3 nearby available slots around a preferred time when requested time is unavailable. Read these and ask caller to pick one exact slot.",
      parameters: {
        type: "object",
        properties: {
          requestedStartISO: {
            type: "string",
            description: "Preferred start datetime in ISO format."
          }
        },
        required: ["requestedStartISO"]
      }
    },
    {
      type: "function",
      name: "book_requested_slot",
      description:
        "Book an appointment slot only after explicit caller confirmation for one exact slot and patient name. Do not call this for ambiguous confirmations.",
      parameters: {
        type: "object",
        properties: {
          patientName: {
            type: "string",
            description: "Patient name to include in calendar event."
          },
          overridePatientName: {
            type: "boolean",
            description: "Set true only when caller explicitly asks to change/correct patient name."
          },
          startISO: {
            type: "string",
            description: "Confirmed slot start in ISO datetime."
          },
          endISO: {
            type: "string",
            description: "Confirmed slot end in ISO datetime."
          }
        },
        required: ["startISO", "endISO"]
      }
    },
    {
      type: "function",
      name: "book_pending_slot",
      description:
        "Book the currently pending/selected slot for this call after caller confirms. Use when slot is already confirmed and only patient name is needed.",
      parameters: {
        type: "object",
        properties: {
          patientName: {
            type: "string",
            description: "Patient name to include in calendar event."
          },
          overridePatientName: {
            type: "boolean",
            description: "Set true only when caller explicitly asks to change/correct patient name."
          }
        }
      }
    }
  ];
}

export function getGoogleRealtimeTools() {
  return [
    {
      functionDeclarations: [
        {
          name: "check_slot_queue",
          description:
            "Check one or more requested times. Use mode=add when caller says 'also check'. Use mode=replace when caller changes preference.",
          parameters: {
            type: "OBJECT",
            properties: {
              requestedStartISOList: {
                type: "ARRAY",
                items: { type: "STRING" },
                description: "Requested datetimes in ISO format."
              },
              mode: {
                type: "STRING",
                description: "How to update queue: add or replace."
              }
            },
            required: ["requestedStartISOList"]
          }
        },
        {
          name: "check_multiple_slots",
          description:
            "Check availability for multiple requested times in one call (for requests like '1 PM or 2 PM').",
          parameters: {
            type: "OBJECT",
            properties: {
              requestedStartISOList: {
                type: "ARRAY",
                items: { type: "STRING" },
                description: "List of requested datetimes in ISO format."
              }
            },
            required: ["requestedStartISOList"]
          }
        },
        {
          name: "check_or_suggest_slot",
          description:
            "Check requested slot first and return availability. If unavailable, return up to 3 nearby alternatives in the same response.",
          parameters: {
            type: "OBJECT",
            properties: {
              requestedStartISO: {
                type: "STRING",
                description: "Requested start datetime in ISO format."
              }
            },
            required: ["requestedStartISO"]
          }
        },
        {
          name: "check_requested_slot",
          description:
            "Check if a specific requested appointment time is available for the clinic doctor. Always call this before stating availability for any requested time.",
          parameters: {
            type: "OBJECT",
            properties: {
              requestedStartISO: {
                type: "STRING",
                description: "Requested start datetime in ISO format."
              }
            },
            required: ["requestedStartISO"]
          }
        },
        {
          name: "suggest_nearby_slots",
          description:
            "Suggest up to 3 nearby available slots around a preferred time when requested time is unavailable. Read these and ask caller to pick one exact slot.",
          parameters: {
            type: "OBJECT",
            properties: {
              requestedStartISO: {
                type: "STRING",
                description: "Preferred start datetime in ISO format."
              }
            },
            required: ["requestedStartISO"]
          }
        },
        {
          name: "book_pending_slot",
          description:
            "Book the currently pending/selected slot for this call after caller confirms. Use when slot is already confirmed and only patient name is needed.",
          parameters: {
            type: "OBJECT",
            properties: {
              patientName: {
                type: "STRING",
                description: "Patient name to include in calendar event."
              },
              overridePatientName: {
                type: "BOOLEAN",
                description: "Set true only when caller explicitly asks to change/correct patient name."
              }
            }
          }
        }
      ]
    }
  ];
}

function nearbySlotsFromAvailability(availability, requestedStartISO) {
  const requestedMs = dayjs(requestedStartISO).valueOf();
  return [...availability.slots]
    .sort((a, b) => {
      const aDelta = Math.abs(dayjs(a.startISO).valueOf() - requestedMs);
      const bDelta = Math.abs(dayjs(b.startISO).valueOf() - requestedMs);
      return aDelta - bDelta;
    })
    .slice(0, 3)
    .sort((a, b) => dayjs(a.startISO).valueOf() - dayjs(b.startISO).valueOf());
}

function toLocalDisplay(iso) {
  return dayjs(iso).tz(config.scheduler.timezone).format("dddd, D MMMM [at] h:mm A");
}

export async function runRealtimeTool(name, args, context = {}) {
  const safeArgs = args || {};
  const sessionState = getSessionState(context.sessionId);

  if (name === "check_slot_queue") {
    const list = Array.isArray(safeArgs.requestedStartISOList) ? safeArgs.requestedStartISOList : [];
    const mode = String(safeArgs.mode || "replace").toLowerCase() === "add" ? "add" : "replace";
    if (!list.length) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time list. Ask caller to restate times."
      };
    }
    const normalizedNew = [];
    for (const entry of list.slice(0, 5)) {
      const iso = await normalizeRequestedStartArg(entry);
      if (iso) normalizedNew.push(iso);
    }
    if (!normalizedNew.length) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time list. Ask caller to restate times."
      };
    }

    const merged = mode === "add" ? [...sessionState.checkQueue, ...normalizedNew] : [...normalizedNew];
    sessionState.checkQueue = [...new Set(merged)];

    const checks = [];
    for (const requestedStartISO of sessionState.checkQueue.slice(0, 6)) {
      const result = await checkRequestedSlotAvailability(
        BOOKING_DOCTOR_KEY,
        requestedStartISO,
        config.scheduler.timezone
      );
      checks.push({
        requestedStartISO,
        requestedDisplayLocal: toLocalDisplay(requestedStartISO),
        ...result
      });
    }

    // Keep booking state aligned with the latest caller intent:
    // prefer an available time from the newly provided list, then fallback to any available checked time.
    let selectedPending = null;
    for (let i = normalizedNew.length - 1; i >= 0; i -= 1) {
      const requestedISO = normalizedNew[i];
      const match = checks.find((item) => item.requestedStartISO === requestedISO && item.available);
      if (match) {
        selectedPending = { startISO: match.startISO, endISO: match.endISO };
        break;
      }
    }
    if (!selectedPending) {
      const anyAvailable = checks.find((item) => item.available);
      if (anyAvailable) {
        selectedPending = { startISO: anyAvailable.startISO, endISO: anyAvailable.endISO };
      }
    }
    if (selectedPending) {
      sessionState.pendingBookingSlot = selectedPending;
    }

    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      mode,
      checkedTimes: checks.map((item) => item.requestedStartISO),
      checks
    };
  }

  if (name === "check_multiple_slots") {
    const list = Array.isArray(safeArgs.requestedStartISOList) ? safeArgs.requestedStartISOList : [];
    if (!list.length) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time list. Ask caller to restate times."
      };
    }
    const normalized = [];
    for (const entry of list.slice(0, 5)) {
      const iso = await normalizeRequestedStartArg(entry);
      if (iso) normalized.push(iso);
    }
    if (!normalized.length) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time list. Ask caller to restate times."
      };
    }
    const checks = [];
    for (const requestedStartISO of normalized) {
      const result = await checkRequestedSlotAvailability(
        BOOKING_DOCTOR_KEY,
        requestedStartISO,
        config.scheduler.timezone
      );
      checks.push({
        requestedStartISO,
        requestedDisplayLocal: toLocalDisplay(requestedStartISO),
        ...result
      });
    }

    // If any requested option is available, set pending slot so follow-up
    // confirmations like "go ahead and book it" can use book_pending_slot reliably.
    let selectedPending = null;
    for (let i = normalized.length - 1; i >= 0; i -= 1) {
      const requestedISO = normalized[i];
      const match = checks.find((item) => item.requestedStartISO === requestedISO && item.available);
      if (match) {
        selectedPending = { startISO: match.startISO, endISO: match.endISO };
        break;
      }
    }
    if (!selectedPending) {
      const anyAvailable = checks.find((item) => item.available);
      if (anyAvailable) {
        selectedPending = { startISO: anyAvailable.startISO, endISO: anyAvailable.endISO };
      }
    }
    if (selectedPending) {
      sessionState.pendingBookingSlot = selectedPending;
    }

    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      checkedTimes: checks.map((item) => item.requestedStartISO),
      checks
    };
  }

  if (name === "check_or_suggest_slot") {
    const requestedStartISO = await normalizeRequestedStartArg(safeArgs.requestedStartISO);
    if (!requestedStartISO) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time. Ask caller to restate date and time."
      };
    }

    const requested = await checkRequestedSlotAvailability(
      BOOKING_DOCTOR_KEY,
      requestedStartISO,
      config.scheduler.timezone
    );
    if (requested.available) {
      sessionState.pendingBookingSlot = {
        startISO: requested.startISO,
        endISO: requested.endISO
      };
      return {
        ok: true,
        action: name,
        doctor: config.scheduler.bookingDoctorName,
        requestedStartISO,
        requestedDisplayLocal: toLocalDisplay(requestedStartISO),
        checkedTimes: [requestedStartISO],
        available: true,
        reason: requested.reason,
        startISO: requested.startISO,
        endISO: requested.endISO,
        startDisplayLocal: toLocalDisplay(requested.startISO),
        endDisplayLocal: toLocalDisplay(requested.endISO),
        calendarId: requested.calendarId
      };
    }

    const start = dayjs(requestedStartISO);
    const availability = await checkAvailability(BOOKING_DOCTOR_KEY, {
      startISO: start.startOf("day").toISOString(),
      endISO: start.add(2, "day").endOf("day").toISOString(),
      timezone: config.scheduler.timezone
    });

    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      requestedStartISO,
      requestedDisplayLocal: toLocalDisplay(requestedStartISO),
      checkedTimes: [requestedStartISO],
      available: false,
      reason: requested.reason,
      slots: nearbySlotsFromAvailability(availability, requestedStartISO)
    };
  }

  if (name === "check_requested_slot") {
    const requestedStartISO = await normalizeRequestedStartArg(safeArgs.requestedStartISO);
    if (!requestedStartISO) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time. Ask caller to restate date and time."
      };
    }
    const result = await checkRequestedSlotAvailability(
      BOOKING_DOCTOR_KEY,
      requestedStartISO,
      config.scheduler.timezone
    );
    if (result.available) {
      sessionState.pendingBookingSlot = {
        startISO: result.startISO,
        endISO: result.endISO
      };
    }
    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      requestedStartISO,
      requestedDisplayLocal: toLocalDisplay(requestedStartISO),
      checkedTimes: [requestedStartISO],
      ...result,
      startDisplayLocal: toLocalDisplay(result.startISO),
      endDisplayLocal: toLocalDisplay(result.endISO)
    };
  }

  if (name === "book_pending_slot") {
    const pending = sessionState.pendingBookingSlot;
    if (!pending?.startISO || !pending?.endISO) {
      return {
        ok: false,
        action: name,
        error: "No pending slot selected yet. Ask caller to confirm an exact time first."
      };
    }

    const providedName = String(safeArgs.patientName || "").trim();
    const overridePatientName = Boolean(safeArgs.overridePatientName);
    if (providedName && (!sessionState.patientNameLocked || overridePatientName)) {
      sessionState.pendingPatientName = providedName;
      sessionState.patientNameLocked = true;
    }
    const patientName = String(sessionState.pendingPatientName || providedName || "Caller")
      .trim()
      .replace(/\s+/g, " ");

    const result = await bookAppointment(
      BOOKING_DOCTOR_KEY,
      pending.startISO,
      pending.endISO,
      patientName
    );
    sessionState.pendingBookingSlot = null;
    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      ...result,
      startDisplayLocal: toLocalDisplay(result.startISO),
      endDisplayLocal: toLocalDisplay(result.endISO),
      confirmationText: `Confirmed: appointment booked for ${patientName} on ${toLocalDisplay(result.startISO)} with ${config.scheduler.bookingDoctorName}.`
    };
  }

  if (name === "suggest_nearby_slots") {
    const requestedStartISO = await normalizeRequestedStartArg(safeArgs.requestedStartISO);
    if (!requestedStartISO) {
      return {
        ok: false,
        action: name,
        error: "Could not understand requested date/time. Ask caller to restate date and time."
      };
    }
    const start = dayjs(requestedStartISO);
    const availability = await checkAvailability(BOOKING_DOCTOR_KEY, {
      startISO: start.startOf("day").toISOString(),
      endISO: start.add(2, "day").endOf("day").toISOString(),
      timezone: config.scheduler.timezone
    });
    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      slots: nearbySlotsFromAvailability(availability, requestedStartISO)
    };
  }

  if (name === "book_requested_slot") {
    const providedName = String(safeArgs.patientName || "").trim();
    const overridePatientName = Boolean(safeArgs.overridePatientName);
    if (providedName && (!sessionState.patientNameLocked || overridePatientName)) {
      sessionState.pendingPatientName = providedName;
      sessionState.patientNameLocked = true;
    }
    const stableCandidate = sessionState.pendingPatientName || providedName;
    const patientName = String(stableCandidate || "Caller")
      .trim()
      .replace(/\s+/g, " ");
    if (!sessionState.pendingPatientName && patientName && patientName !== "Caller") {
      sessionState.pendingPatientName = patientName;
      sessionState.patientNameLocked = true;
    }
    const normalizedStart = await normalizeRequestedStartArg(safeArgs.startISO);
    const fallbackStart = sessionState.pendingBookingSlot?.startISO || "";
    const startISO = normalizedStart || fallbackStart;
    let endISO = safeArgs.endISO ? String(safeArgs.endISO) : "";
    if (!startISO) {
      return {
        ok: false,
        action: name,
        error: "Could not understand booking time."
      };
    }
    if (!endISO && sessionState.pendingBookingSlot?.startISO === startISO) {
      endISO = sessionState.pendingBookingSlot.endISO;
    }
    if (!endISO) {
      endISO = dayjs(startISO).add(config.scheduler.slotMinutes, "minute").toISOString();
    } else {
      const parsedEnd = dayjs(endISO);
      if (!parsedEnd.isValid()) {
        endISO = dayjs(startISO).add(config.scheduler.slotMinutes, "minute").toISOString();
      }
    }
    const start = dayjs(startISO);
    const end = dayjs(endISO);
    if (!start.isValid() || !end.isValid() || !end.isAfter(start) || end.diff(start, "minute") > 90) {
      endISO = start.add(config.scheduler.slotMinutes, "minute").toISOString();
    }
    const result = await bookAppointment(BOOKING_DOCTOR_KEY, startISO, endISO, patientName);
    sessionState.pendingBookingSlot = null;
    return {
      ok: true,
      action: name,
      doctor: config.scheduler.bookingDoctorName,
      ...result,
      startDisplayLocal: toLocalDisplay(result.startISO),
      endDisplayLocal: toLocalDisplay(result.endISO),
      confirmationText: `Confirmed: appointment booked for ${patientName} on ${toLocalDisplay(result.startISO)} with ${config.scheduler.bookingDoctorName}.`
    };
  }

  return {
    ok: false,
    error: `Unknown tool: ${name}`
  };
}
