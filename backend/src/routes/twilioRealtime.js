import { Router } from "express";
import twilio from "twilio";
import { config } from "../config.js";

const router = Router();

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

router.post("/realtime/voice", (req, res) => {
  const publicBaseUrl = derivePublicBaseUrl(req);
  const twiml = new twilio.twiml.VoiceResponse();
  const connect = twiml.connect();
  connect.stream({
    url: `${toWebSocketBaseUrl(publicBaseUrl)}/twilio/realtime/stream`,
    track: "inbound_track"
  });
  res.type("text/xml").send(twiml.toString());
});

router.get("/realtime/status", (_req, res) => {
  res.json({
    ok: true,
    mode: "realtime",
    twilioVoiceWebhook: `${config.appBaseUrl}/twilio/realtime/voice`,
    twilioMediaStream: `${toWebSocketBaseUrl(config.appBaseUrl)}/twilio/realtime/stream`
  });
});

export default router;
