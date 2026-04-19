# Voice Booking MVP

Local-first project scaffold for:
- Twilio inbound voice calls
- speech capture and conversational slot selection
- Google Calendar availability + booking

## Structure

- `backend/` Express service with Twilio and Google routes

## Quick Start

1. Install dependencies:
   - `cd backend`
   - `npm install`
2. Create env file:
   - `cp .env.example .env`
3. Fill required env values in `.env`
4. Start app:
   - `npm run dev`
5. Connect Google once:
   - Open `http://localhost:3000/auth/google`
6. Configure Twilio voice webhook:
   - Legacy gather flow: `POST /twilio/voice`
   - Realtime streaming flow: `POST /twilio/realtime/voice`
7. Configure Twilio WhatsApp sandbox webhook (optional):
   - Incoming message webhook: `POST /twilio/whatsapp`

## Implemented Core Functions

- `checkAvailability(doctor, dateRange)`
  - File: `backend/src/services/scheduler/availabilityService.js`
- `bookAppointment(doctor, start, end, patientName)`
  - File: `backend/src/services/scheduler/bookingService.js`

## Realtime Voice Flow (Recommended)

1. Twilio hits `POST /twilio/realtime/voice`.
2. Twilio opens media stream websocket at `/twilio/realtime/stream`.
3. Backend bridges audio to OpenAI Realtime API (STT + LLM + TTS).
4. LLM can call booking tools:
   - `check_requested_slot`
   - `suggest_nearby_slots`
   - `book_requested_slot`
5. Tool outputs are returned to model and spoken back to caller.

## Gather/TwiML Flow (Legacy)

1. Caller says preferred date/time.
2. Service checks calendar and reads 3 slot options.
3. Caller confirms option.
4. Service books event in Google Calendar.

## AI Provider Selection

You can keep both OpenAI and Google configs in `.env` and select provider at runtime:

- `AI_PROVIDER=auto` (default)
  - uses OpenAI if `OPENAI_API_KEY` exists
  - otherwise uses Google AI if `GOOGLE_AI_API_KEY` exists
- `AI_PROVIDER=openai`
- `AI_PROVIDER=google`

For Google text NLU path:
- `GOOGLE_AI_API_KEY`
- `GOOGLE_AI_MODEL` (example: `gemini-2.5-flash`)
- `GOOGLE_AI_BASE_URL` (default: `https://generativelanguage.googleapis.com/v1beta`)

For Google realtime voice path:
- `GOOGLE_AI_REALTIME_MODEL` (example: `gemini-2.0-flash-live-001`)
- `GOOGLE_AI_REALTIME_URL` (default Gemini Live websocket URL)
- `GOOGLE_AI_REALTIME_INSTRUCTIONS`

You do not need to remove/comment OpenAI variables when using Google:
- Set `AI_PROVIDER=google` to force Google paths.
- Set `AI_PROVIDER=auto` to prefer OpenAI when key is present, otherwise fallback to Google.

## WhatsApp Booking Bot

Endpoint:
- `POST /twilio/whatsapp`

Flow:
1. User sends preferred date/time on WhatsApp.
2. Service checks exact slot availability.
3. If available:
   - asks for patient name (if missing),
   - asks for final YES confirmation,
   - books event in Google Calendar.
4. If unavailable:
   - returns top nearby slots,
   - user can send a new time to continue.

Twilio setup:
- In Twilio WhatsApp Sandbox (or WhatsApp sender), set "When a message comes in" to:
  - `https://<your-public-url>/twilio/whatsapp`
  - method: `POST`
