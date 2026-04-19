import express from "express";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { config, validateCriticalConfig } from "./config.js";
import twilioWebhookRoutes from "./routes/twilioWebhook.js";
import googleAuthRoutes from "./routes/googleAuth.js";
import twilioRealtimeRoutes from "./routes/twilioRealtime.js";
import twilioWhatsAppRoutes from "./routes/twilioWhatsApp.js";
import { attachRealtimeBridgeToTwilioSocket } from "./services/ai/realtimeBridge.js";

const app = express();
const httpServer = createServer(app);
const streamWss = new WebSocketServer({ noServer: true });

app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "voice-booking-mvp-backend",
    auth: `${config.appBaseUrl}/auth/google`,
    twilioVoiceWebhook: `${config.appBaseUrl}/twilio/voice`,
    twilioRealtimeVoiceWebhook: `${config.appBaseUrl}/twilio/realtime/voice`,
    twilioWhatsAppWebhook: `${config.appBaseUrl}/twilio/whatsapp`
  });
});

app.use("/auth", googleAuthRoutes);
app.use("/twilio", twilioWebhookRoutes);
app.use("/twilio", twilioRealtimeRoutes);
app.use("/twilio", twilioWhatsAppRoutes);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Internal Server Error", message: err.message });
});

httpServer.on("upgrade", (request, socket, head) => {
  const reqUrl = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (reqUrl.pathname !== "/twilio/realtime/stream") {
    socket.destroy();
    return;
  }
  streamWss.handleUpgrade(request, socket, head, (ws) => {
    streamWss.emit("connection", ws, request);
  });
});

streamWss.on("connection", (ws) => {
  attachRealtimeBridgeToTwilioSocket(ws);
});

httpServer.listen(config.port, () => {
  const missing = validateCriticalConfig();
  if (missing.length) {
    console.warn(`Missing env vars: ${missing.join(", ")}`);
  }
  console.log(`Backend running on http://localhost:${config.port}`);
  console.log(`Connect Google once: http://localhost:${config.port}/auth/google`);
  console.log(`Twilio realtime webhook: http://localhost:${config.port}/twilio/realtime/voice`);
});
