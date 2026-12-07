# RentUrRide Line

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/NanaWhan/renturride-line/actions/workflows/ci.yml/badge.svg)](https://github.com/NanaWhan/renturride-line/actions/workflows/ci.yml)

An AI middleman on a phone line for car rentals in Ghana. It answers at any hour, finds a car, calls the owner to confirm the car is really free, and only then texts the Paystack payment link.

Built for the Twilio Voice AI Hackathon on Twilio Conversation Relay. Open source under the [MIT license](LICENSE).

## Try it

- PHONE NUMBER: coming soon
- BROWSER DEMO: https://renturride-line.fly.dev/demo (coming soon)

The demo cars are sample data and payments run in Paystack test mode. A good first call:

1. "I need an automatic car in East Legon from Friday 10am to Sunday 6pm."
2. "The first one sounds good. My name is Kofi Mensah."
3. "Yes, please hold it." Then stay on the line while the assistant checks with the owner.

On the browser demo page you get two phones: the renter phone calls the line, and the owner phone rings in the same page so you can press 1 (free) or 2 (not free). If you call the phone number instead, the owner is simulated and says yes after about 8 seconds.

## Who it's for and why

People renting cars in Ghana from small fleet owners. Owners double-book and answer late. Renters call around, wait, and sometimes pay before they know the car is really free.

The line answers at any hour. It holds the car for 30 minutes, phones the owner to confirm, and sends the payment link only after the owner says yes. If the owner says no, the renter hears it on the call and gets another option. If the owner does not pick up, the owner gets a text link and the renter can ask for a call back.

## What a call sounds like

Cars, prices and names here are sample data. The model's own wording changes from call to call; the greeting, owner prompt and tool lines are from the code.

```text
Assistant: Hi, you've reached RentUrRide. I'm an AI assistant. What car do you need, and when?
Caller:    I need an automatic car in East Legon from Friday 10am to Sunday 6pm.
Assistant: One moment.
Assistant: I found one free car. A Toyota Corolla 2019, automatic, 450 cedis a day, in East Legon.
Caller:    That works. My name is Kofi Mensah.
Assistant: So that is Friday 10:00 to Sunday 18:00, pickup in East Legon, for Kofi Mensah. Is that right?
Caller:    Yes.
Assistant: It's held for 30 minutes. Let me check with the owner. Stay on the line, it takes about a minute.
           (the owner's phone rings: "Hi, this is the RentUrRide assistant, an AI. A customer wants your
           Toyota Corolla 2019 from Friday 10:00 to Sunday 18:00, pickup East Legon. Press 1 if it's free, 2 if not.")
Owner:     (presses 1)
Assistant: The owner confirmed the car is free. I'm texting you the payment link now.
```

## How it uses Twilio

| Twilio feature | Where it is used |
| --- | --- |
| Conversation Relay | `src/twilio/twiml.ts` returns `<Connect><ConversationRelay>` with `dtmfDetection`, `interruptible="any"`, `ignoreBackchannel` and `applicationReconnect`. Twilio does speech to text and text to speech; `src/relay.ts` talks to it over a WebSocket (`/ws`). |
| Interruptions | `interrupt` messages cut the current reply short and trim the saved history to what the caller actually heard (`applyInterrupt` in `src/agent/session.ts`). |
| Outbound owner call | `src/twilio/calls.ts` places the call with the Twilio REST client. The owner hears a greeting, then answers with keypad 1 or 2 or by voice. |
| Call back to the renter | The same module calls the renter back when the owner answers a text link after the renter hung up. |
| Voice SDK (browser demo) | `public/demo.js` and `src/twilio/token.ts`. Each demo page gets a paired renter and owner identity, so two visitors at once do not hear each other's calls. |
| Request signatures | Every Twilio webhook and the WebSocket upgrade are checked with `twilio.validateRequest` (`src/twilio/verify.ts`). |

## Features

- Car search by dates, area, gearbox and budget, backed by the RentUrRide backend.
- 30 minute hold, then an owner confirmation call. The owner can be real, simulated, or a browser phone.
- Payment link by SMS (Paystack test mode, sent by the backend), only after the owner said yes. The agent checks first, and the backend refuses too.
- Owner did not answer: the backend texts the owner a link, the renter can pick another car or book a call back.
- Booking status by caller number.
- Barge-in, a spoken "One moment." when a reply is slow, and "Just a moment more." when a later model round is slow.
- Groq as the main model with Gemini as backup, each with a first-response time limit.
- Guards: 5 calls per hour per caller, 10 minute call limit, a spoken "very busy" message when both models are rate limited, a 5 second backend timeout.
- Backend wake-up ping when a call or the demo page starts, so a sleeping backend is ready by the time the caller asks for a car.

## Architecture

```mermaid
flowchart LR
  Caller([Caller phone]) -->|phone call| Twilio[Twilio Voice]
  Browser([Browser demo page]) -->|Voice SDK| Twilio
  Twilio -->|webhooks and TwiML| Service
  Twilio <-->|Conversation Relay WebSocket| Service["Voice service on Fly.io"]
  Service -->|streamed chat| Groq["Groq (main model)"]
  Service -.->|backup| Gemini["Gemini (backup model)"]
  Service -->|REST: place owner call| Twilio
  Twilio -->|owner call| Owner([Owner phone or browser])
  Service -->|HTTPS with service token| Backend["RentUrRide backend (.NET) on Fly.io"]
  Backend --> DB[("PostgreSQL on Neon")]
  Backend --> Paystack["Paystack test mode"]
  Backend --> SMS["SMS to renter and owner"]
  Backend -->|signed callback when owner taps the link| Service
```

The request flow, the sequence diagram and what is simulated are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Latency

Every turn is logged with the time to the first model token, the token counts, the model that answered and the number of tool rounds (`src/metrics.ts`, written to `logs/turns-<date>.jsonl`). `scripts/latency.ts` plays a scripted call several times against the real models and backend and saves p50, p90 and max for the first token, the whole turn and each backend call under `logs/latency/`. Run it with `npx tsx scripts/latency.ts --runs 3` (same `.env` values as the text chat).

Numbers from a live call: coming soon.

## Run it locally

You need Node 24 and npm.

```bash
npm ci
cp .env.example .env
npm test
npm run typecheck
npm run dev
```

Fill in `.env` first (use `copy` on Windows). `npm run dev` needs every Twilio, model and backend value in `.env.example`, and `PUBLIC_HOST` must be a public host that reaches your machine, such as a tunnel, with no scheme. The `TWILIO_API_KEY`, `TWILIO_API_SECRET` and `TWILIO_TWIML_APP_SID` values are only for the browser demo; without them `/token` returns 503.

To try the agent without Twilio, use the text chat. It needs only the model keys, `GEMINI_MODEL`, `BACKEND_BASE_URL` and `VOICE_SERVICE_TOKEN`:

```bash
npm run chat
```

The owner is simulated there and answers yes after 8 seconds. `npm run chat -- --replay <file>` replays recorded model output instead of calling the models (it still reads the same `.env` values).

Production build: `npm run build`, then `npm start`. For Fly.io and the Twilio console settings see [docs/DEPLOY.md](docs/DEPLOY.md).

## Conventions

- TypeScript in strict mode. TypeScript 6 is pinned because typescript-eslint does not support TypeScript 7 yet.
- ESLint (type-aware, strict) and Prettier are enforced in CI. Run `npm run lint` and `npm run format` before you push.
- Tests in `test/` mirror `src/`. `npm run test:coverage` prints coverage.
- Commits follow `type(scope): summary`.
- No secrets in the repo. Configuration comes from environment variables.
- Every behaviour change ships with tests.

## Project layout

| Path | What is in it |
| --- | --- |
| `src/agent/` | The turn loop (`runner.ts`), call state (`session.ts`) and system prompts (`prompts.ts`) |
| `src/tools/` | Tools the model can call: `renter.ts` (search, hold, owner check, payment link, status, call back) and `owner.ts` (record the owner's answer, keypad handler) |
| `src/llm/` | Groq and Gemini providers and the fallback with time limits (the replay provider for tests is in `test/llm/fakes.ts`) |
| `src/twilio/` | TwiML, signature check, outbound calls, browser demo tokens |
| `src/backend/` | Client for the RentUrRide voice endpoints and the wake-up ping |
| `src/relay.ts`, `src/server.ts` | The Conversation Relay WebSocket handler and the Fastify routes |
| `src/coordinator.ts` | Matches the renter's wait to the owner's answer and handles late answers and call backs |
| `src/guards.ts` | Per-caller call limit |
| `public/` | The browser demo page |
| `scripts/` | `chat.ts` (text chat), `latency.ts` (latency run), `seed-demo.sql` (demo cars, run with `psql`) |
| `test/` | Vitest tests |
| `docs/` | `DEPLOY.md` and `ARCHITECTURE.md` |

## Built with

Node 24, TypeScript, Fastify with `@fastify/websocket`, the `twilio` SDK, Twilio Conversation Relay and the Twilio Voice SDK for browsers, the `openai` SDK pointed at Groq, `@google/genai` for Gemini, zod, Vitest. The backend is a separate .NET project with Paystack in test mode.

## License

MIT. See [LICENSE](LICENSE).
