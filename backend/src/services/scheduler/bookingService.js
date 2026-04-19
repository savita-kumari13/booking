import { config } from "../../config.js";
import { getAuthorizedCalendarClient } from "../calendar/googleCalendarClient.js";

function resolveCalendarId(doctor) {
  const key = (doctor || "default").trim().toLowerCase().replace(/\s+/g, "_");
  return (
    config.scheduler.doctorCalendarMap[key] ||
    config.scheduler.doctorCalendarMap.default ||
    config.scheduler.defaultCalendarId
  );
}

export async function bookAppointment(doctor, startISO, endISO, patientName) {
  const calendarId = resolveCalendarId(doctor);
  const calendar = await getAuthorizedCalendarClient();

  const event = await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: `Appointment: ${patientName}`,
      description: `Booked by voice assistant for ${doctor}.`,
      start: {
        dateTime: startISO,
        timeZone: config.scheduler.timezone
      },
      end: {
        dateTime: endISO,
        timeZone: config.scheduler.timezone
      }
    }
  });

  return {
    eventId: event.data.id,
    htmlLink: event.data.htmlLink,
    startISO,
    endISO
  };
}
