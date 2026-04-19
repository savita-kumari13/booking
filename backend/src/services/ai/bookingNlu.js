import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { OpenAI } from "openai";
import { config } from "../../config.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const openai =
  config.openai.apiKey
    ? new OpenAI({
        apiKey: config.openai.apiKey,
        baseURL: config.openai.baseUrl || undefined
      })
    : null;

function resolveProvider() {
  const explicit = String(config.ai.provider || "auto").toLowerCase();
  if (explicit === "openai" || explicit === "google") {
    return explicit;
  }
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

function parseModelResponseText(rawText) {
  const parsed = extractJsonObject(rawText || "");
  return parsed || null;
}

function normalizeSpeechText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\b(a|p)\.?m\.?\b/g, "$1m")
    .replace(/[^\w\s:']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRequestedStart(cleaned, tz) {
  const now = dayjs().tz(tz);
  let date = now;
  let hasDateSignal = false;
  let hasTimeSignal = false;

  if (/\bday after tomorrow\b/i.test(cleaned)) {
    date = now.add(2, "day");
    hasDateSignal = true;
  } else if (/\bday before tomorrow\b/i.test(cleaned)) {
    date = now.add(1, "day");
    hasDateSignal = true;
  } else if (/\btomorrow\b/i.test(cleaned)) {
    date = now.add(1, "day");
    hasDateSignal = true;
  } else if (/\btoday\b/i.test(cleaned)) {
    date = now;
    hasDateSignal = true;
  }

  const explicitDateMatch = cleaned.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:of\s+)?(january|february|march|april|may|june|july|august|september|october|november|december)\b/i
  );
  if (explicitDateMatch) {
    const day = Number(explicitDateMatch[1]);
    const monthName = explicitDateMatch[2].toLowerCase();
    const monthIndexMap = {
      january: 0,
      february: 1,
      march: 2,
      april: 3,
      may: 4,
      june: 5,
      july: 6,
      august: 7,
      september: 8,
      october: 9,
      november: 10,
      december: 11
    };
    const monthIndex = monthIndexMap[monthName];
    if (Number.isInteger(monthIndex)) {
      let parsedDate = dayjs.tz(
        `${now.year()}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")} 09:00`,
        "YYYY-MM-DD HH:mm",
        tz
      );
      if (parsedDate.isBefore(now.startOf("day"))) {
        parsedDate = parsedDate.add(1, "year");
      }
      date = parsedDate;
      hasDateSignal = true;
    }
  }

  const timeMatch = cleaned.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (timeMatch) {
    hasTimeSignal = true;
    let hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2] || 0);
    const meridian = timeMatch[3].toLowerCase();

    if (meridian === "pm" && hour < 12) hour += 12;
    if (meridian === "am" && hour === 12) hour = 0;

    return date.hour(hour).minute(minute).second(0).millisecond(0).toISOString();
  }

  const hhmm24Match = cleaned.match(/\b(?:at\s*)?([01]?\d|2[0-3])[:\s]([0-5]\d)\b/i);
  if (hhmm24Match) {
    hasTimeSignal = true;
    const hour = Number(hhmm24Match[1]);
    const minute = Number(hhmm24Match[2]);
    return date.hour(hour).minute(minute).second(0).millisecond(0).toISOString();
  }

  const plainHourMatch = cleaned.match(/\bat\s*(\d{1,2})\b/i);
  if (plainHourMatch) {
    hasTimeSignal = true;
    let hour = Number(plainHourMatch[1]);
    if (hour >= 1 && hour <= 7) {
      hour += 12;
    }
    if (hour >= 8 && hour <= 23) {
      return date.hour(hour).minute(0).second(0).millisecond(0).toISOString();
    }
  }

  if (/\bmorning\b/i.test(cleaned)) {
    hasTimeSignal = true;
    return date.hour(10).minute(0).second(0).millisecond(0).toISOString();
  }
  if (/\bafternoon\b/i.test(cleaned)) {
    hasTimeSignal = true;
    return date.hour(15).minute(0).second(0).millisecond(0).toISOString();
  }
  if (/\bevening\b/i.test(cleaned)) {
    hasTimeSignal = true;
    return date.hour(18).minute(0).second(0).millisecond(0).toISOString();
  }

  if (hasDateSignal && !hasTimeSignal) {
    return date.hour(10).minute(0).second(0).millisecond(0).toISOString();
  }

  return "";
}

function cleanExtractedName(value) {
  if (!value) return "";
  return value
    .replace(
      /\b(my name is|my name|i am|this is|tomorrow|today|day after tomorrow|day before tomorrow|at|on|for)\b.*$/i,
      ""
    )
    .replace(/[^a-z\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeRequestedStart(rawValue, tz) {
  if (!rawValue) return "";
  const raw = String(rawValue).trim();
  if (!raw) return "";

  const direct = dayjs(raw);
  if (direct.isValid()) {
    return direct.tz(tz).toISOString();
  }

  const tzParsed = dayjs.tz(raw, tz);
  return tzParsed.isValid() ? tzParsed.toISOString() : "";
}

function extractPatientName(cleaned) {
  const patterns = [
    /\b(?:my name is|name is|i am|i'm|this is|myself)\s+([a-z]+(?:\s+[a-z]+){0,2})\b/i,
    /\b(?:book(?:\s+appointment)?\s+for)\s+([a-z]+(?:\s+[a-z]+){0,2})\b/i,
    /\b(?:told you|it is|it's)\s+([a-z]+(?:\s+[a-z]+){0,2})\b/i,
    /^([a-z]+(?:\s+[a-z]+){0,2})\s+(?:today|tomorrow|day after tomorrow|day before tomorrow)\b/i
  ];

  for (const pattern of patterns) {
    const match = cleaned.match(pattern);
    if (match?.[1]) {
      const name = cleanExtractedName(match[1]);
      if (name) return name;
    }
  }
  return "";
}

function fallbackParse(transcript) {
  const cleaned = normalizeSpeechText(transcript);
  const patientName = extractPatientName(cleaned);
  const requestedStartISO = parseRequestedStart(cleaned, config.scheduler.timezone);

  return {
    doctor: "default",
    patientName: patientName || "Caller",
    requestedStartISO,
    confidence: 0.4
  };
}

async function parseWithOpenAI(prompt, transcript, tz) {
  if (!openai) {
    throw new Error("OPENAI_API_KEY is not configured.");
  }

  let parsed = null;
  try {
    const response = await openai.responses.create({
      model: config.openai.model,
      input: prompt
    });
    parsed = parseModelResponseText(response.output_text || "");
  } catch {
    // Some OpenAI-compatible providers only support chat.completions.
    const completion = await openai.chat.completions.create({
      model: config.openai.model,
      messages: [
        {
          role: "system",
          content:
            "Return only strict JSON with keys patientName, requestedStartISO, confidence. Normalize natural language dates/times."
        },
        { role: "user", content: prompt }
      ],
      temperature: 0.1
    });
    const content = completion.choices?.[0]?.message?.content || "";
    parsed = parseModelResponseText(content);
  }

  if (!parsed) {
    throw new Error("Could not parse model JSON output.");
  }

  const normalizedTranscript = normalizeSpeechText(transcript);
  return {
    doctor: "default",
    patientName: cleanExtractedName(parsed.patientName || "") || extractPatientName(normalizedTranscript) || "Caller",
    requestedStartISO: normalizeRequestedStart(parsed.requestedStartISO, tz),
    confidence: Number(parsed.confidence || 0)
  };
}

async function parseWithGoogle(prompt, transcript, tz) {
  const apiKey = config.googleAi.apiKey;
  if (!apiKey) {
    throw new Error("GOOGLE_AI_API_KEY is not configured.");
  }

  const model = config.googleAi.model;
  const endpoint = `${config.googleAi.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      generationConfig: {
        temperature: 0.1
      },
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
    throw new Error(`Google AI request failed: ${response.status} ${text}`);
  }

  const data = await response.json();
  const text = (data.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .map((part) => part?.text || "")
    .join("\n");
  const parsed = parseModelResponseText(text);

  if (!parsed) {
    throw new Error("Could not parse Google model JSON output.");
  }

  const normalizedTranscript = normalizeSpeechText(transcript);
  return {
    doctor: "default",
    patientName: cleanExtractedName(parsed.patientName || "") || extractPatientName(normalizedTranscript) || "Caller",
    requestedStartISO: normalizeRequestedStart(parsed.requestedStartISO, tz),
    confidence: Number(parsed.confidence || 0)
  };
}

export async function extractBookingRequest(transcript, tz = config.scheduler.timezone) {
  if (!transcript?.trim()) {
    return null;
  }
  const normalizedTranscript = normalizeSpeechText(transcript);
  const provider = resolveProvider();
  if (provider === "none") {
    return fallbackParse(normalizedTranscript);
  }

  const prompt = `Extract appointment booking details from a caller transcript.
Return strict JSON with keys:
- patientName (string)
- requestedStartISO (ISO datetime or empty string)
- confidence (0 to 1)
Assume doctor is fixed and do not infer doctor names.
Use timezone ${tz}.

Caller transcript: "${normalizedTranscript}"`;

  try {
    if (provider === "google") {
      return await parseWithGoogle(prompt, normalizedTranscript, tz);
    }
    return await parseWithOpenAI(prompt, normalizedTranscript, tz);
  } catch {
    return fallbackParse(normalizedTranscript);
  }
}
