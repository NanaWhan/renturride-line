# Architecture

How one renter call moves through RentUrRide Line. File names are relative to the repo root. For deploying, see [DEPLOY.md](DEPLOY.md).

## The parts

| Part | Job |
| --- | --- |
| Twilio Voice and Conversation Relay | Phone network, speech to text, text to speech, keypad digits |
| Voice service (this repo, Fly.io) | Webhooks, the WebSocket, the model loop, the tools, the owner coordination |
| OpenRouter, Gemini and Groq | The model. Claude Haiku 5.5 through OpenRouter is the main one, Gemini the first backup, Groq the second |
| RentUrRide backend (separate .NET project, Fly.io) | Cars, holds, owner answers, payment links, SMS, Paystack |

The voice service keeps no database. Call state lives in memory (`src/agent/session.ts`, `src/coordinator.ts`) and the backend holds everything that must survive.

## One call, step by step

1. **Incoming call.** Twilio posts to `POST /voice/incoming` (`src/server.ts`). The service checks the `X-Twilio-Signature` header against the public URL and form fields (`src/twilio/verify.ts`). A bad signature gets 403.
2. **Call limit.** `CallRateLimiter` (`src/guards.ts`) allows 5 calls per hour per caller number. Browser demo calls are counted per open demo page instead, 20 per hour. `DailyCallLimit` stops all calls after 8 in one UTC day (`DAILY_CALL_LIMIT`). Over a limit, the caller hears a short refusal and the call ends.
3. **Wake-up.** `BackendWaker` sends a fire-and-forget `GET /health/ready` to the backend, at most once every 30 seconds, so a sleeping backend starts while the greeting plays.
4. **TwiML.** The reply (`src/twilio/twiml.ts`) is `<Connect><ConversationRelay>` with the welcome greeting, `dtmfDetection`, `interruptible="any"`, `preemptible="true"`, `reportInputDuringAgentSpeech="any"`, `ignoreBackchannel` and `applicationReconnect`, plus a `role=renter` parameter. The greeting says it is an AI assistant and that the call is recorded. `<Start><Recording>` before it records both sides. The owner call and the call back do the same.
5. **WebSocket.** Twilio opens `wss://<PUBLIC_HOST>/ws`. The upgrade is signature-checked too. `src/relay.ts` validates each message with zod: `setup`, `prompt`, `interrupt`, `dtmf`, `error`. Anything else is logged and dropped.
6. **Setup.** The `setup` message creates a `CallSession` with the caller's number. A 5 minute timer starts; when it fires the assistant says goodbye and the call ends.
7. **Prompt.** Each final `prompt` (the caller's words) starts a turn in `runTurn` (`src/agent/runner.ts`). A new turn aborts the old one. Partial prompts (`last: false`) are ignored.
8. **Turn.** The model gets the system prompt, a "Known so far" line with call facts, and the last 6 caller turns. Text is streamed to Twilio as it arrives (`{type: "text", token, last: false}`), so speech starts before the reply is finished. The turn ends with an empty token and `last: true`.
9. **Slow replies.** If nothing was spoken after 1.5 seconds, the assistant says "One moment." In a model round that follows a tool call, "Just a moment more." is spoken after 2.5 seconds without text.
10. **Tool rounds.** The model can call tools (`src/tools/renter.ts`). Up to 4 rounds per turn; after that the caller hears an apology and is asked to repeat. Tool arguments are validated with zod, and a tool error goes back to the model as text so it can explain it.
11. **Interruptions.** An `interrupt` message aborts the running turn and cuts the saved reply to what the caller heard before speaking. While the owner is being called, words the caller says are kept and given to the model together with the owner's answer, before it can send a payment link. If the line drops during a reply and comes back, the assistant says so and asks if the caller is still there.
12. **Hang up.** When the socket closes, the turn is aborted and the coordinator marks the renter as gone.

## The renter's tools

| Tool | What it does |
| --- | --- |
| `search_cars` | Free cars for the dates, from the backend search |
| `create_hold` | Holds one option for 30 minutes. The idempotency key is the call id plus the car, so a retry does not double-hold |
| `confirm_with_owner` | Asks the owner (see below). Speaks progress while it waits |
| `cancel_hold` | Cancels the unpaid hold, stops the owner request and any payment link |
| `send_payment_link` | Asks the backend to text the payment link. Refused unless the owner said yes in this call |
| `get_booking_status` | The caller's latest 3 bookings, by phone number |
| `schedule_callback` | Books a call back after the owner did not answer. Needs the owner's text link, and sends it if that has not happened yet |

## Owner confirmation

`confirm_with_owner` calls `Coordinator.requestOwnerAnswer` (`src/coordinator.ts`), which waits up to 60 seconds. The owner target is one of:

- `simulated`: the coordinator answers yes after 8 seconds. This is the default for phone callers (`OWNER_TARGET_FOR_PHONE_CALLERS`).
- A phone number: `src/twilio/calls.ts` places a real call that rings for 25 seconds.
- `client:owner-<pair>`: the owner panel of the same browser demo page.

For a real call, Twilio fetches `POST /voice/owner?bookingId=...`, which returns Conversation Relay TwiML with `role=owner`. The owner hears the car, dates and pickup area and presses 1 (free) or 2 (not free). After 2 the assistant asks when the car is free again; a second 2 records "no", and so does silence or hanging up. The owner can also answer by voice; then the model calls `record_owner_answer` (`src/tools/owner.ts`). Two unclear keys count as no answer. Only a key can cut the owner's greeting short: speech during it is ignored, and the owner is asked again about 3 seconds after it ends.

The answer goes to the backend (`owner-answer`, channel `call`). The backend records it, and on "no" blocks the car for the owner's dates. The renter's waiting tool call then returns: yes lets the agent send the payment link, no or no answer makes it offer another car.

While waiting, the renter hears "Let me check with the owner. Stay on the line, it takes about a minute." (only the second sentence if the assistant already mentioned the owner) and then "Still waiting for the owner." every 10 seconds.

## Cancelling

If the caller says something like "cancel" or "never mind" while the owner is being called, the wait ends at once and the model decides what to do with their words. `cancel_hold` asks the backend to release the hold (`POST /api/voice/holds/{id}/cancel`), which also closes any link the owner was sent. After that a late yes from the owner is told the request is closed, and nobody is texted. A paid booking cannot be cancelled on this line.

If the payment link was already sent, the assistant asks the caller not to pay it. If they pay anyway, the backend refunds the payment and the booking stays cancelled.

## Owner did not answer

1. The call times out, or `POST /call-status` reports `no-answer`, `busy`, `failed`, `canceled` or `completed` for the owner's call.
2. The coordinator records "no answer" and the tool asks the backend for an owner link (`owner-link`). The backend texts the owner a one-time link.
3. The renter is offered another car now, or a call back. `schedule_callback` stores the renter's number and ends the call.
4. When the owner taps yes or no, the backend sends a signed callback to `POST /backend/owner-answer`. The signature is HMAC-SHA256 over the raw body with `VOICE_CALLBACK_SECRET`, checked in constant time (`src/callbacks.ts`).
5. For a yes, the coordinator asks the backend for the payment link, then calls the renter back. Twilio fetches `POST /voice/callback`, and the renter hears whether the car was confirmed, refused, or the hold ran out.
6. If the owner answers yes by call after the renter stopped waiting (the wait timed out, or the renter hung up), the coordinator sends the payment link directly (`sendLinkDirectly`) and logs it.

## Sequence

```mermaid
sequenceDiagram
  participant R as Renter
  participant T as Twilio
  participant V as Voice service
  participant M as Model
  participant B as RentUrRide backend
  participant O as Owner
  R->>T: calls the number
  T->>V: POST /voice/incoming (signed)
  V-->>T: TwiML with Conversation Relay
  T->>V: WebSocket /ws, setup
  R->>T: "automatic car in East Legon, Friday to Sunday"
  T->>V: prompt (speech as text)
  V->>M: stream chat with tools
  M-->>V: tool call search_cars
  V->>B: GET /api/voice/vehicles/search
  B-->>V: free cars
  M-->>V: text tokens
  V-->>T: text tokens
  T-->>R: speech
  M-->>V: tool call create_hold
  V->>B: POST /api/voice/holds
  M-->>V: tool call confirm_with_owner
  V->>T: REST: call the owner
  T->>O: owner call, press 1 or 2
  O->>T: key 1
  T->>V: dtmf 1
  V->>B: POST owner-answer (yes)
  M-->>V: tool call send_payment_link
  V->>B: POST payment-link
  B->>R: SMS with payment link
```

## Model fallback

`src/llm/provider.ts` builds the chain: Claude Haiku 5.5 through OpenRouter, then Gemini, then Groq. Each step is a `FallbackProvider` (`src/llm/fallback.ts`), so the free pair is itself the backup of the main model. Without `OPENROUTER_API_KEY` the chain is Gemini, then Groq.

- The main model gets 2 seconds to produce its first event. On a timeout, a 5xx, a 429 or a network error, the same request goes to the backup, and the turn log records which model answered.
- The backup gets 8 seconds for its first event. If it gives nothing, the turn fails with `BackupTimeoutError`, and the caller hears "Sorry, I'm having trouble right now. Could you say that again?"
- If the models are all rate limited, the caller hears that the assistant is very busy, and the call ends.
- After three failures close together the main model is skipped for a minute, so callers do not wait on it every turn.
- After that, only a pause is limited, not the whole reply. If the first model goes quiet mid sentence for one first-event limit, or for two after a full sentence, the backup is asked to carry on. If the model that took over is silent for 8 seconds, the turn fails.

## Safety guards

| Guard | Where |
| --- | --- |
| Twilio signature on every webhook and the WebSocket upgrade | `src/server.ts`, `src/twilio/verify.ts` |
| HMAC signature on the backend callback | `src/callbacks.ts` |
| 5 calls per hour per caller, 8 calls a day in total | `src/guards.ts` |
| 60 demo tokens and 60 call attempts per hour per visitor IP, 20 calls per hour per open demo page | `src/server.ts` |
| 5 minute call limit | `src/relay.ts` |
| Owner target must be `simulated`, a phone number or `client:<id>`; the relay only accepts `client:` targets from call parameters | `src/config.ts`, `src/relay.ts` |
| Tool arguments and backend responses validated with zod | `src/tools/`, `src/backend/client.ts` |
| Backend calls time out after 5 seconds | `src/backend/client.ts` |
| No payment link before the owner said yes | `src/tools/renter.ts`, and the backend refuses too |
| Optional access code for browser demo calls (`DEMO_ACCESS_CODE`); without it the token can receive calls but not place them | `src/server.ts` (`/token`), `src/twilio/token.ts` |
| Browser demo only takes calls from its own pages (`client:renter-<id>`) | `src/server.ts` (`/voice/client`) |

## What is simulated in the demo

- **The owner.** The browser demo lets a person play the owner. For calls to a phone number, the owner is simulated and says yes after 8 seconds.
- **Payments.** Paystack runs in test mode. No real money moves.
- **Cars.** The fleet is demo data (`scripts/seed-demo.sql`).
- **State.** The coordinator and rate limiters are in memory on one machine. A restart forgets open owner requests and the hourly limits. The daily count is read back from Twilio.
