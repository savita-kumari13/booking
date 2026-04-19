import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { config } from "../../config.js";
import { getAuthorizedCalendarClient } from "../calendar/googleCalendarClient.js";

dayjs.extend(utc);
dayjs.extend(timezone);

function resolveCalendarId(doctor) {
  const key = (doctor || "default").trim().toLowerCase().replace(/\s+/g, "_");
  return (
    config.scheduler.doctorCalendarMap[key] ||
    config.scheduler.doctorCalendarMap.default ||
    config.scheduler.defaultCalendarId
  );
}

function overlaps(startA, endA, startB, endB) {
  return startA.isBefore(endB) && startB.isBefore(endA);
}

function parseRequestedDateTime(requestedStartISO, tz) {
  const raw = String(requestedStartISO || "").trim();
  if (!raw) return null;

  const hasExplicitOffset = /[zZ]|[+-]\d{2}:\d{2}$/.test(raw);
  let parsed;
  if (hasExplicitOffset) {
    parsed = dayjs(raw).tz(tz);
  } else {
    parsed = dayjs.tz(raw, tz);
    if (!parsed.isValid()) {
      parsed = dayjs(raw).tz(tz);
    }
  }

  return parsed.isValid() ? parsed : null;
}

export async function checkAvailability(doctor, dateRange) {
  const calendarId = resolveCalendarId(doctor);
  const tz = dateRange.timezone || config.scheduler.timezone;

  const rangeStart = dayjs.tz(dateRange.startISO, tz);
  const rangeEnd = dayjs.tz(dateRange.endISO, tz);

  const calendar = await getAuthorizedCalendarClient();
  const eventsRes = await calendar.events.list({
    calendarId,
    timeMin: rangeStart.toISOString(),
    timeMax: rangeEnd.toISOString(),
    singleEvents: true,
    orderBy: "startTime"
  });

  const busy = (eventsRes.data.items || [])
    .map((event) => {
      const start = event.start?.dateTime || event.start?.date;
      const end = event.end?.dateTime || event.end?.date;
      if (!start || !end) return null;
      return {
        start: dayjs(start),
        end: dayjs(end)
      };
    })
    .filter(Boolean);

  const slotMinutes = config.scheduler.slotMinutes;
  const slots = [];
  let cursor = rangeStart.startOf("day");

  while (cursor.isBefore(rangeEnd) && slots.length < 12) {
    const workStart = cursor
      .tz(tz)
      .hour(config.scheduler.workdayStartHour)
      .minute(0)
      .second(0)
      .millisecond(0);
    const workEnd = cursor
      .tz(tz)
      .hour(config.scheduler.workdayEndHour)
      .minute(0)
      .second(0)
      .millisecond(0);

    let pointer = workStart;
    while (!pointer.add(slotMinutes, "minute").isAfter(workEnd)) {
      const slotStart = pointer;
      const slotEnd = pointer.add(slotMinutes, "minute");
      const isBusy = busy.some((b) => overlaps(slotStart, slotEnd, b.start, b.end));
      if (!isBusy && slotStart.isAfter(dayjs())) {
        slots.push({
          startISO: slotStart.toISOString(),
          endISO: slotEnd.toISOString(),
          display: slotStart.tz(tz).format("dddd, D MMMM YYYY h:mm A")
        });
      }
      pointer = pointer.add(slotMinutes, "minute");
      if (slots.length >= 12) break;
    }
    cursor = cursor.add(1, "day");
  }

  return { doctor, calendarId, timezone: tz, slots };
}

export async function checkRequestedSlotAvailability(doctor, requestedStartISO, tz = config.scheduler.timezone) {
  const calendarId = resolveCalendarId(doctor);
  const start = parseRequestedDateTime(requestedStartISO, tz);
  if (!start) {
    return { available: false, reason: "invalid_time", startISO: "", endISO: "" };
  }
  const end = start.add(config.scheduler.slotMinutes, "minute");
  const now = dayjs().tz(tz);

  const workStart = start
    .hour(config.scheduler.workdayStartHour)
    .minute(0)
    .second(0)
    .millisecond(0);
  const workEnd = start
    .hour(config.scheduler.workdayEndHour)
    .minute(0)
    .second(0)
    .millisecond(0);

  if (!start.isAfter(now)) {
    return { available: false, reason: "past", startISO: start.toISOString(), endISO: end.toISOString() };
  }

  if (start.isBefore(workStart) || end.isAfter(workEnd)) {
    return { available: false, reason: "outside_working_hours", startISO: start.toISOString(), endISO: end.toISOString() };
  }

  const calendar = await getAuthorizedCalendarClient();
  const eventsRes = await calendar.events.list({
    calendarId,
    timeMin: start.subtract(config.scheduler.slotMinutes, "minute").toISOString(),
    timeMax: end.toISOString(),
    singleEvents: true,
    orderBy: "startTime"
  });

  const busy = (eventsRes.data.items || [])
    .map((event) => {
      const eventStart = event.start?.dateTime || event.start?.date;
      const eventEnd = event.end?.dateTime || event.end?.date;
      if (!eventStart || !eventEnd) return null;
      return {
        start: dayjs(eventStart),
        end: dayjs(eventEnd)
      };
    })
    .filter(Boolean)
    .some((event) => overlaps(start, end, event.start, event.end));

  return {
    available: !busy,
    reason: busy ? "busy" : "free",
    startISO: start.toISOString(),
    endISO: end.toISOString(),
    calendarId
  };
}
