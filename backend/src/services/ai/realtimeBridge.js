import WebSocket from "ws";
import { config } from "../../config.js";
import {
  clearRealtimeSession,
  getGoogleRealtimeTools,
  getRealtimeTools,
  runRealtimeTool
} from "./realtimeToolbox.js";

const OPENAI_BETA_HEADER = "realtime=v1";
const REALTIME_BOOKING_POLICY = [
  "Speed is critical: begin speaking within one short sentence immediately after user stops.",
  "Do not repeat acknowledgement phrases. At most one short acknowledgement per user request.",
  "If an acknowledgement was already spoken, provide the result directly without another checking phrase.",
  "Never use vague phrasing like 'that time is available'; always say the exact time explicitly.",
  "If caller says also/and check another time, treat it as an additional availability check, not a rejection or fallback.",
  "If caller corrects a time, discard old time and use corrected time immediately.",
  "Never answer availability without tool output for that exact time; use check_or_suggest_slot or check_slot_queue.",
  "If unavailable, only read slots from tool output and ask caller to choose one exact slot.",
  "After booking, read confirmationText/startDisplayLocal exactly from tool result.",
  "If caller picks a suggested slot, ask patient name immediately in one short sentence and do not run any additional checks before asking.",
  "After receiving patient name, immediately acknowledge booking action and call book_pending_slot when a slot is already selected.",
  "Ask patient name only once per booking attempt. If caller repeats same name, do not ask again.",
  "Do not ask the user to select exact slot if they already named one exact slot (for example 3:30 PM).",
  "Never use broken words like 'stop' or 'slope' when referring to slots.",
  "Patient name must stay stable once captured in the call; do not mutate spelling automatically.",
  "When caller gives a patient name, repeat and persist the exact same name string; do not substitute with a different common name.",
  "When calling book_requested_slot, set overridePatientName=true only if caller explicitly asks to change/correct the name.",
  "Keep each sentence short and avoid extra filler.",
  `Clinic hours are from ${config.scheduler.workdayStartHour}:00 to ${config.scheduler.workdayEndHour}:00 in ${config.scheduler.timezone}.`
].join(" ");
const TURN_SILENCE_END_MS = 500;
const TURN_SPEECH_RMS_THRESHOLD = 0.022;
const TURN_MIN_SPEECH_FRAMES = 2;
const TOOL_ACK_FALLBACK_DELAY_MS = 1200;

function toJson(payload) {
  return JSON.stringify(payload);
}

function safeParse(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function normalizeRealtimeModel(model) {
  if (!model) return "";
  return model.startsWith("models/") ? model : `models/${model}`;
}

function base64ToBytes(base64) {
  return Uint8Array.from(Buffer.from(base64, "base64"));
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function decodeMuLawByte(muLaw) {
  const mu = ~muLaw & 0xff;
  const sign = mu & 0x80 ? -1 : 1;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  const magnitude = ((mantissa << 3) + 0x84) << exponent;
  return sign * (magnitude - 0x84);
}

function encodeMuLawSample(sample) {
  const BIAS = 0x84;
  const CLIP = 32635;
  let pcm = Math.max(-CLIP, Math.min(CLIP, sample | 0));
  let sign = 0;
  if (pcm < 0) {
    pcm = -pcm;
    sign = 0x80;
  }
  pcm += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1);
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  const mu = ~(sign | (exponent << 4) | mantissa) & 0xff;
  return mu;
}

function decodeMuLawBase64ToPcm16(base64Payload) {
  const muBytes = base64ToBytes(base64Payload);
  const pcm = new Int16Array(muBytes.length);
  for (let i = 0; i < muBytes.length; i += 1) {
    pcm[i] = decodeMuLawByte(muBytes[i]);
  }
  return pcm;
}

function pcm16ToBytes(pcm) {
  const out = new Uint8Array(pcm.length * 2);
  for (let i = 0; i < pcm.length; i += 1) {
    const s = pcm[i];
    out[i * 2] = s & 0xff;
    out[i * 2 + 1] = (s >> 8) & 0xff;
  }
  return out;
}

function bytesToPcm16(bytes) {
  const out = new Int16Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < out.length; i += 1) {
    const lo = bytes[i * 2];
    const hi = bytes[i * 2 + 1];
    let value = lo | (hi << 8);
    if (value & 0x8000) value -= 0x10000;
    out[i] = value;
  }
  return out;
}

function resampleLinear(input, sourceRate, targetRate) {
  if (sourceRate === targetRate) return input;
  const ratio = targetRate / sourceRate;
  const outputLength = Math.max(1, Math.round(input.length * ratio));
  const output = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const srcPos = i / ratio;
    const srcIdx = Math.floor(srcPos);
    const srcFrac = srcPos - srcIdx;
    const s1 = input[Math.min(srcIdx, input.length - 1)];
    const s2 = input[Math.min(srcIdx + 1, input.length - 1)];
    output[i] = Math.round(s1 + (s2 - s1) * srcFrac);
  }
  return output;
}

function twilioMulaw8kToGooglePcm16kBase64(muLawBase64) {
  const pcm8k = decodeMuLawBase64ToPcm16(muLawBase64);
  const pcm16k = resampleLinear(pcm8k, 8000, 16000);
  return bytesToBase64(pcm16ToBytes(pcm16k));
}

function calculateNormalizedRmsFromMuLawBase64(muLawBase64) {
  const pcm = decodeMuLawBase64ToPcm16(muLawBase64);
  if (!pcm.length) return 0;
  let sumSquares = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const normalized = pcm[i] / 32768;
    sumSquares += normalized * normalized;
  }
  return Math.sqrt(sumSquares / pcm.length);
}

function googlePcm24kBase64ToTwilioMulaw8kBase64(pcmBase64) {
  const pcm24k = bytesToPcm16(base64ToBytes(pcmBase64));
  const pcm8k = resampleLinear(pcm24k, 24000, 8000);
  const mu = new Uint8Array(pcm8k.length);
  for (let i = 0; i < pcm8k.length; i += 1) {
    mu[i] = encodeMuLawSample(pcm8k[i]);
  }
  return bytesToBase64(mu);
}

function isInboundTwilioMedia(msg) {
  const track = msg?.media?.track;
  if (!track) return true;
  return String(track).toLowerCase() === "inbound";
}

function buildRealtimeUrl() {
  const base = config.openai.realtimeUrl.replace(/\/$/, "");
  const model = encodeURIComponent(config.openai.realtimeModel);
  return `${base}?model=${model}`;
}

function createSessionUpdateEvent() {
  return {
    type: "session.update",
    session: {
      instructions: config.openai.realtimeInstructions,
      voice: config.openai.realtimeVoice,
      input_audio_format: "g711_ulaw",
      output_audio_format: "g711_ulaw",
      turn_detection: {
        type: "server_vad",
        silence_duration_ms: 500,
        prefix_padding_ms: 300,
        threshold: 0.55
      },
      tools: getRealtimeTools(),
      tool_choice: "auto"
    }
  };
}

function resolveRealtimeProvider() {
  const explicit = String(config.ai.provider || "auto").toLowerCase();
  if (explicit === "openai" || explicit === "google") {
    return explicit;
  }
  if (config.openai.apiKey) return "openai";
  if (config.googleAi.apiKey) return "google";
  return "none";
}

function buildGoogleRealtimeUrl() {
  const base = config.googleAi.realtimeUrl.replace(/\/$/, "");
  const apiKey = encodeURIComponent(config.googleAi.apiKey);
  return `${base}?key=${apiKey}`;
}

function createGoogleSetupEvent() {
  const combinedInstructions = `${config.googleAi.realtimeInstructions} ${REALTIME_BOOKING_POLICY}`.trim();
  return {
    setup: {
      model: normalizeRealtimeModel(config.googleAi.realtimeModel),
      generationConfig: {
        responseModalities: ["AUDIO"]
      },
      systemInstruction: {
        parts: [{ text: combinedInstructions }]
      },
      tools: getGoogleRealtimeTools()
    }
  };
}

function createGoogleInitialGreetingEvent() {
  return {
    clientContent: {
      turns: [
        {
          role: "user",
          parts: [
            {
              text: `Caller just connected. Greet naturally in one short sentence as ${config.scheduler.bookingDoctorName}'s clinic assistant, then ask for preferred appointment date and time.`
            }
          ]
        }
      ],
      turnComplete: true
    }
  };
}

function createGoogleFallbackAckEvent() {
  return {
    clientContent: {
      turns: [
        {
          role: "user",
          parts: [
            {
              text: "Reply with one short acknowledgement only: One moment while I check."
            }
          ]
        }
      ],
      turnComplete: true
    }
  };
}

function createGoogleBookingAckEvent() {
  return {
    clientContent: {
      turns: [
        {
          role: "user",
          parts: [
            {
              text: "Reply with one short acknowledgement only: Thanks, booking that now."
            }
          ]
        }
      ],
      turnComplete: true
    }
  };
}

function hasToolName(toolCall, target) {
  const names = (toolCall?.functionCalls || []).map((c) => String(c?.name || ""));
  return names.includes(target);
}

function isSlowOperationTool(toolCall) {
  const names = (toolCall?.functionCalls || []).map((c) => String(c?.name || ""));
  return names.some((name) =>
    [
      "check_or_suggest_slot",
      "check_slot_queue",
      "check_multiple_slots",
      "check_requested_slot"
    ].includes(name)
  );
}

function isFunctionCallDone(event) {
  return (
    event?.type === "response.output_item.done" &&
    event?.item?.type === "function_call" &&
    event?.item?.name &&
    event?.item?.call_id
  );
}

async function handleFunctionCall(openAiWs, event, context = {}) {
  const fnName = event.item.name;
  const callId = event.item.call_id;
  const args = safeParse(event.item.arguments || "{}") || {};

  let result;
  try {
    result = await runRealtimeTool(fnName, args, context);
  } catch (error) {
    result = {
      ok: false,
      error: error?.message || "Tool execution failed."
    };
  }

  openAiWs.send(
    toJson({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(result)
      }
    })
  );
  openAiWs.send(toJson({ type: "response.create" }));
}

async function handleGoogleFunctionCalls(googleWs, toolCall, cancelledCallIds, context = {}) {
  const functionCalls = toolCall?.functionCalls || [];
  if (!functionCalls.length) return false;

  const functionResponses = [];
  for (const call of functionCalls) {
    const callId = call?.id || call?.callId || "";
    if (callId && cancelledCallIds.has(callId)) continue;
    const fnName = call?.name;
    if (!fnName) continue;
    let args = call?.args || call?.arguments || {};
    if (typeof args === "string") {
      args = safeParse(args) || {};
    }
    let result;
    try {
      console.log("[realtime-google] tool_call", fnName, args);
      result = await runRealtimeTool(fnName, args, context);
      console.log("[realtime-google] tool_result", fnName, result);
    } catch (error) {
      result = { ok: false, error: error?.message || "Tool execution failed." };
      console.error("[realtime-google] tool_error", fnName, result.error);
    }
    if (callId && cancelledCallIds.has(callId)) continue;
    functionResponses.push({
      id: callId || `${fnName}-${Date.now()}`,
      name: fnName,
      response: result
    });
  }

  if (!functionResponses.length) return false;
  googleWs.send(
    toJson({
      toolResponse: {
        functionResponses
      }
    })
  );
  return true;
}

export function attachRealtimeBridgeToTwilioSocket(twilioWs) {
  let streamSid = "";
  const provider = resolveRealtimeProvider();

  if (provider === "none") {
    twilioWs.close(1011, "No AI provider API key configured.");
    return;
  }

  if (provider === "google") {
    if (!config.googleAi.apiKey) {
      twilioWs.close(1011, "GOOGLE_AI_API_KEY is missing for realtime mode.");
      return;
    }
    attachGoogleRealtimeBridge(twilioWs);
    return;
  }

  if (!config.openai.apiKey) {
    twilioWs.close(1011, "OPENAI_API_KEY is missing for realtime mode.");
    return;
  }

  const openAiWs = new WebSocket(buildRealtimeUrl(), {
    headers: {
      Authorization: `Bearer ${config.openai.apiKey}`,
      "OpenAI-Beta": OPENAI_BETA_HEADER
    }
  });

  openAiWs.on("open", () => {
    openAiWs.send(toJson(createSessionUpdateEvent()));
  });

  openAiWs.on("message", async (raw) => {
    const event = safeParse(raw.toString());
    if (!event) return;

    if (event.type === "response.audio.delta" && event.delta && streamSid) {
      twilioWs.send(
        toJson({
          event: "media",
          streamSid,
          media: { payload: event.delta }
        })
      );
      return;
    }

    if (event.type === "input_audio_buffer.speech_started" && streamSid) {
      // Stop currently buffered outbound audio so callers can interrupt naturally.
      twilioWs.send(toJson({ event: "clear", streamSid }));
      openAiWs.send(toJson({ type: "response.cancel" }));
      return;
    }

    if (isFunctionCallDone(event)) {
      await handleFunctionCall(openAiWs, event, { sessionId: streamSid });
    }
  });

  twilioWs.on("message", (raw) => {
    const msg = safeParse(raw.toString());
    if (!msg) return;

    if (msg.event === "start") {
      streamSid = msg.start?.streamSid || streamSid;
      return;
    }

    if (msg.event === "media" && msg.media?.payload && openAiWs.readyState === WebSocket.OPEN) {
      if (!isInboundTwilioMedia(msg)) return;
      openAiWs.send(
        toJson({
          type: "input_audio_buffer.append",
          audio: msg.media.payload
        })
      );
      return;
    }

    if (msg.event === "stop") {
      if (openAiWs.readyState === WebSocket.OPEN || openAiWs.readyState === WebSocket.CONNECTING) {
        openAiWs.close();
      }
    }
  });

  const closeBoth = () => {
    clearRealtimeSession(streamSid);
    if (openAiWs.readyState === WebSocket.OPEN || openAiWs.readyState === WebSocket.CONNECTING) {
      openAiWs.close();
    }
    if (twilioWs.readyState === WebSocket.OPEN || twilioWs.readyState === WebSocket.CONNECTING) {
      twilioWs.close();
    }
  };

  twilioWs.on("close", closeBoth);
  twilioWs.on("error", closeBoth);
  openAiWs.on("error", closeBoth);
  openAiWs.on("close", () => {
    if (twilioWs.readyState === WebSocket.OPEN || twilioWs.readyState === WebSocket.CONNECTING) {
      twilioWs.close();
    }
  });
}

function attachGoogleRealtimeBridge(twilioWs) {
  let streamSid = "";
  let modelSpeaking = false;
  let callerSpeaking = false;
  let currentTurnId = 0;
  let currentTurnStartedAt = 0;
  let lastSpeechAt = 0;
  let processingTurnId = 0;
  let processingTurnEndedAt = 0;
  let firstAudioLoggedForTurn = 0;
  let ackSentTurnId = 0;
  let toolOutputSentTurnId = 0;
  let consecutiveSpeechFrames = 0;
  const cancelledCallIds = new Set();
  const googleWs = new WebSocket(buildGoogleRealtimeUrl());

  const beginCallerTurn = (nowMs) => {
    currentTurnId += 1;
    currentTurnStartedAt = nowMs;
    firstAudioLoggedForTurn = 0;
    console.log("[realtime-google] turn_start", { turnId: currentTurnId });
  };

  const markCallerTurnComplete = (nowMs) => {
    processingTurnId = currentTurnId;
    processingTurnEndedAt = nowMs;
    console.log("[realtime-google] turn_end", {
      turnId: processingTurnId,
      speechMs: currentTurnStartedAt ? nowMs - currentTurnStartedAt : undefined
    });
  };

  googleWs.on("open", () => {
    googleWs.send(toJson(createGoogleSetupEvent()));
    googleWs.send(toJson(createGoogleInitialGreetingEvent()));
  });

  googleWs.on("message", async (raw) => {
    const event = safeParse(raw.toString());
    if (!event) return;

    if (event.serverContent?.interrupted && streamSid) {
      modelSpeaking = false;
      twilioWs.send(toJson({ event: "clear", streamSid }));
      return;
    }

    if (event.serverContent?.turnComplete) {
      modelSpeaking = false;
    }

    const parts = event.serverContent?.modelTurn?.parts || [];
    for (const part of parts) {
      if (part?.inlineData?.data && streamSid) {
        modelSpeaking = true;
        if (processingTurnId && firstAudioLoggedForTurn !== processingTurnId) {
          firstAudioLoggedForTurn = processingTurnId;
          console.log("[realtime-google] first_audio_latency", {
            turnId: processingTurnId,
            latencyMs: processingTurnEndedAt ? Date.now() - processingTurnEndedAt : undefined
          });
        }
        const muLawPayload = googlePcm24kBase64ToTwilioMulaw8kBase64(part.inlineData.data);
        twilioWs.send(
          toJson({
            event: "media",
            streamSid,
            media: { payload: muLawPayload }
          })
        );
      }
    }

    if (event.toolCallCancellation?.ids?.length) {
      for (const callId of event.toolCallCancellation.ids) {
        cancelledCallIds.add(callId);
      }
    }

    if (event.toolCall) {
      if (
        (isSlowOperationTool(event.toolCall) ||
          hasToolName(event.toolCall, "book_requested_slot") ||
          hasToolName(event.toolCall, "book_pending_slot")) &&
        processingTurnId &&
        firstAudioLoggedForTurn !== processingTurnId &&
        ackSentTurnId !== processingTurnId &&
        toolOutputSentTurnId !== processingTurnId &&
        Date.now() - processingTurnEndedAt >
          (hasToolName(event.toolCall, "book_requested_slot") || hasToolName(event.toolCall, "book_pending_slot")
            ? 200
            : TOOL_ACK_FALLBACK_DELAY_MS)
      ) {
        ackSentTurnId = processingTurnId;
        const ackEvent = hasToolName(event.toolCall, "book_requested_slot") ||
          hasToolName(event.toolCall, "book_pending_slot")
          ? createGoogleBookingAckEvent()
          : createGoogleFallbackAckEvent();
        googleWs.send(toJson(ackEvent));
        console.log("[realtime-google] fallback_ack_sent", {
          turnId: processingTurnId,
          on: "tool_call",
          kind:
            hasToolName(event.toolCall, "book_requested_slot") || hasToolName(event.toolCall, "book_pending_slot")
              ? "booking"
              : "availability"
        });
      }
      const sentToolOutput = await handleGoogleFunctionCalls(googleWs, event.toolCall, cancelledCallIds, {
        sessionId: streamSid
      });
      if (sentToolOutput && processingTurnId) {
        toolOutputSentTurnId = processingTurnId;
      }
    }
  });

  twilioWs.on("message", (raw) => {
    const msg = safeParse(raw.toString());
    if (!msg) return;

    if (msg.event === "start") {
      streamSid = msg.start?.streamSid || streamSid;
      return;
    }

    if (msg.event === "media" && msg.media?.payload && googleWs.readyState === WebSocket.OPEN) {
      if (!isInboundTwilioMedia(msg)) return;
      const nowMs = Date.now();
      const rms = calculateNormalizedRmsFromMuLawBase64(msg.media.payload);
      const speechDetected = rms >= TURN_SPEECH_RMS_THRESHOLD;

      if (speechDetected) {
        consecutiveSpeechFrames += 1;
        if (!callerSpeaking && consecutiveSpeechFrames >= TURN_MIN_SPEECH_FRAMES) {
          beginCallerTurn(nowMs);
          callerSpeaking = true;
        }
        lastSpeechAt = nowMs;
      } else {
        consecutiveSpeechFrames = 0;
        if (callerSpeaking && nowMs - lastSpeechAt >= TURN_SILENCE_END_MS) {
          callerSpeaking = false;
          markCallerTurnComplete(nowMs);
        }
      }

      googleWs.send(
        toJson({
          realtimeInput: {
            mediaChunks: [
              {
                mimeType: "audio/pcm;rate=16000",
                data: twilioMulaw8kToGooglePcm16kBase64(msg.media.payload)
              }
            ]
          }
        })
      );
      return;
    }

    if (msg.event === "stop") {
      if (googleWs.readyState === WebSocket.OPEN || googleWs.readyState === WebSocket.CONNECTING) {
        googleWs.close();
      }
    }
  });

  const closeBoth = () => {
    clearRealtimeSession(streamSid);
    if (googleWs.readyState === WebSocket.OPEN || googleWs.readyState === WebSocket.CONNECTING) {
      googleWs.close();
    }
    if (twilioWs.readyState === WebSocket.OPEN || twilioWs.readyState === WebSocket.CONNECTING) {
      twilioWs.close();
    }
  };

  twilioWs.on("close", closeBoth);
  twilioWs.on("error", closeBoth);
  googleWs.on("error", closeBoth);
  googleWs.on("close", (code, reason) => {
    console.warn(`Google realtime websocket closed: ${code} ${reason?.toString() || ""}`.trim());
    if (twilioWs.readyState === WebSocket.OPEN || twilioWs.readyState === WebSocket.CONNECTING) {
      twilioWs.close();
    }
  });
}
