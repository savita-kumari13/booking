import { google } from "googleapis";
import { config } from "../../config.js";
import { readJsonFile, writeJsonFile } from "../../utils/tokenStore.js";

const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendars.readonly"
];

export function createOAuthClient() {
  return new google.auth.OAuth2(
    config.google.clientId,
    config.google.clientSecret,
    config.google.redirectUri
  );
}

export async function getAuthUrl() {
  const oauth2Client = createOAuthClient();
  return oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES
  });
}

export async function exchangeCodeForTokens(code) {
  const oauth2Client = createOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  await writeJsonFile(config.google.tokensPath, tokens);
  return tokens;
}

export async function getAuthorizedCalendarClient() {
  const tokens = await readJsonFile(config.google.tokensPath);
  if (!tokens) {
    throw new Error("Google tokens not found. Authorize once at /auth/google.");
  }

  const oauth2Client = createOAuthClient();
  oauth2Client.setCredentials(tokens);

  oauth2Client.on("tokens", async (newTokens) => {
    const merged = { ...tokens, ...newTokens };
    await writeJsonFile(config.google.tokensPath, merged);
  });

  return google.calendar({ version: "v3", auth: oauth2Client });
}
