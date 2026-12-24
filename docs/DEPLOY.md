# Deploying RentUrRide Line

The voice service runs as one small Fly.io machine next to Twilio's US region (`iad`). It talks to the RentUrRide backend's voice endpoints (`/api/voice/*`).

## Build and run locally

```
docker build -t renturride-line:local .
docker run --env-file .env -p 8080:8080 renturride-line:local
```

`GET /health` returns `{"ok":true}`. `GET /demo` serves the two-phone demo page.

## Configuration

All settings are environment variables, checked at startup (`src/config.ts`). See `.env.example` for the full list. On Fly, non-secret values live in `fly.toml` and secrets are set with `fly secrets set`.

| Variable | Where | Notes |
| --- | --- | --- |
| `PUBLIC_HOST` | secret or env | Host Twilio reaches, no scheme, e.g. `renturride-line.fly.dev` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_NUMBER` | secret | Account and the voice number |
| `TWILIO_API_KEY`, `TWILIO_API_SECRET`, `TWILIO_TWIML_APP_SID` | secret | Browser demo tokens; without them `/token` returns 503 |
| `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, `GEMINI_MODEL` | secret / env | Backup models (free tiers) |
| `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` | secret / env | Main model. Optional; without the key Gemini answers first |
| `BACKEND_BASE_URL`, `VOICE_SERVICE_TOKEN`, `VOICE_CALLBACK_SECRET` | secret | Must match the backend's `VOICE_SERVICE_TOKEN` and `VOICE_CALLBACK_SECRET` |
| `OWNER_TARGET_FOR_PHONE_CALLERS` | env | `simulated` for judges calling the number |
| `DEMO_ACCESS_CODE` | secret | Code the demo page asks for before a live call. Empty means anyone can call. Calls to the phone number do not ask for it |
| `CLIENT_IP_HEADER` | `fly.toml` | `fly-client-ip`, so the token limit counts real visitors, not Fly's proxy |

## Twilio console

- Phone number: voice webhook `POST https://<PUBLIC_HOST>/voice/incoming`, status callback `POST https://<PUBLIC_HOST>/call-status`.
- TwiML App (browser demo): voice URL `POST https://<PUBLIC_HOST>/voice/client`.
- Voice geographic permissions: United States and Ghana only. Usage triggers at $15 and $20.

## Backend

The backend needs `VOICE_SERVICE_TOKEN`, `VOICE_CALLBACK_URL` (`https://<PUBLIC_HOST>/backend/owner-answer`), `VOICE_CALLBACK_SECRET`, `PUBLIC_API_BASE` and Paystack test mode. The voice schema change (B1) must be applied to its database before the voice endpoints work.

To keep costs down the backend machine stops when idle and Fly starts it on the next request. The voice service hides that start: opening `/demo` or a signed incoming call sends a fire-and-forget `GET <BACKEND_BASE_URL>/health/ready` (at most once every 30 seconds, 15 second timeout), so the backend and its database are awake before the caller asks for a car. Each ping logs `backend_wake` with its status and time in ms, or `backend_wake_failed`. The ping never delays or fails a call. If cold starts still show during judging, set `min_machines_running = 1` in the backend's `fly.toml`.

Backend health: `GET /health` answers without touching the database (used by Fly's check). `GET /health/ready` also checks the database and returns 503 when it can't reach it.

## End-to-end checks after a deploy

| Check | Expected |
| --- | --- |
| `GET /health` | `{"ok":true}` |
| Call the number, book a car, simulated owner | Agent says it is an AI assistant, confirms dates, holds the car, owner says yes after about 8 s, payment link arrives by SMS |
| `/demo` in two tabs | Each tab's owner panel rings only for its own renter call; pressing 1 confirms |
| Owner presses 2 | Agent offers the next car |
| Owner silent | Owner gets an SMS link; renter can ask for a call back; answering the link triggers the call back |
| Ask "what's my booking status?" | Agent reads the latest bookings for the caller's number |
| Pay the link with a Paystack test card | Booking confirmed, confirmation SMS |
| Twilio Billing after the checks | Spend noted in the work log |
