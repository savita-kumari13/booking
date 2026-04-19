import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const srcDir = path.dirname(__filename);
const backendRoot = path.resolve(srcDir, "..");

const defaultEnvPath = path.resolve(backendRoot, ".env");
const legacyEnvPath = path.resolve(backendRoot, "src/.env");

if (fs.existsSync(defaultEnvPath)) {
  dotenv.config({ path: defaultEnvPath });
} else if (fs.existsSync(legacyEnvPath)) {
  dotenv.config({ path: legacyEnvPath });
} else {
  dotenv.config();
}

function readEnv(name, fallback = undefined) {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  return value;
}

function parseJsonEnv(name, fallback) {
  const raw = readEnv(name);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export const config = {
  port: Number(readEnv("PORT", "3000")),
  appBaseUrl: readEnv("APP_BASE_URL", "http://localhost:3000"),
  ai: {
    provider: readEnv("AI_PROVIDER", "auto")
  },
  twilio: {
    accountSid: readEnv("TWILIO_ACCOUNT_SID", ""),
    authToken: readEnv("TWILIO_AUTH_TOKEN", ""),
    number: readEnv("TWILIO_NUMBER", ""),
    voice: readEnv("TWILIO_VOICE", "alice"),
    language: readEnv("TWILIO_LANGUAGE", "en-IN"),
    preferRealtimeEntry: readEnv("TWILIO_PREFER_REALTIME_ENTRY", "true") === "true"
  },
  openai: {
    apiKey: readEnv("OPENAI_API_KEY", ""),
    baseUrl: readEnv("OPENAI_BASE_URL", ""),
    model: readEnv("OPENAI_MODEL", "gpt-4.1-mini"),
    realtimeModel: readEnv("OPENAI_REALTIME_MODEL", "gpt-4o-realtime-preview"),
    realtimeVoice: readEnv("OPENAI_REALTIME_VOICE", "alloy"),
    realtimeUrl: readEnv("OPENAI_REALTIME_URL", "wss://api.openai.com/v1/realtime"),
    realtimeInstructions: readEnv(
      "OPENAI_REALTIME_INSTRUCTIONS",
      "You are a natural voice clinic assistant. Keep responses concise and friendly. Confirm booking details before finalizing."
    )
  },
  googleAi: {
    apiKey: readEnv("GOOGLE_AI_API_KEY", ""),
    model: readEnv("GOOGLE_AI_MODEL", "gemini-2.5-flash"),
    baseUrl: readEnv("GOOGLE_AI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta"),
    realtimeModel: readEnv("GOOGLE_AI_REALTIME_MODEL", "gemini-2.5-flash-native-audio-latest"),
    realtimeUrl: readEnv(
      "GOOGLE_AI_REALTIME_URL",
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
    ),
    realtimeInstructions: readEnv(
      "GOOGLE_AI_REALTIME_INSTRUCTIONS",
      "You are a natural voice clinic assistant. Keep responses concise, clarify ambiguous times, and confirm booking details before booking."
    )
  },
  google: {
    clientId: readEnv("GOOGLE_CLIENT_ID", ""),
    clientSecret: readEnv("GOOGLE_CLIENT_SECRET", ""),
    redirectUri: readEnv("GOOGLE_REDIRECT_URI", "http://localhost:3000/auth/google/callback"),
    tokensPath: path.resolve(backendRoot, readEnv("GOOGLE_TOKENS_PATH", "./tokens/google-oauth-tokens.json"))
  },
  scheduler: {
    defaultCalendarId: readEnv("DEFAULT_CALENDAR_ID", "primary"),
    doctorCalendarMap: parseJsonEnv("DOCTOR_CALENDAR_MAP", { default: "primary" }),
    bookingDoctorKey: readEnv("BOOKING_DOCTOR_KEY", "default"),
    bookingDoctorName: readEnv("BOOKING_DOCTOR_NAME", "Dr. Savita"),
    timezone: readEnv("BOOKING_TIMEZONE", "Asia/Kolkata"),
    slotMinutes: Number(readEnv("SLOT_MINUTES", "30")),
    workdayStartHour: Number(readEnv("WORKDAY_START_HOUR", "9")),
    workdayEndHour: Number(readEnv("WORKDAY_END_HOUR", "17"))
  }
};

export function validateCriticalConfig() {
  const missing = [];
  if (!config.google.clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!config.google.clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
  if (!config.google.redirectUri) missing.push("GOOGLE_REDIRECT_URI");
  if (!config.twilio.authToken) missing.push("TWILIO_AUTH_TOKEN");
  if (!config.openai.apiKey && !config.googleAi.apiKey) {
    missing.push("OPENAI_API_KEY or GOOGLE_AI_API_KEY");
  }
  return missing;
}
