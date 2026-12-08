# Crossed Line

Call a phone number and you land on a crossed line. Two strangers are mid-conversation and don't know you're listening: Gus, a Glaswegian chef, and Wren, a Yorkshire porter, at the Saltmarsh Hotel. They're planning something about "the Duchess" before the courier comes at six.

You can stay quiet and listen, or cut in. Lie to them, threaten them, earn their trust, or hang up and call back later. They remember you. How it ends is up to you.

Built for the Twilio Voice AI Hackathon (Track 2) on Twilio ConversationRelay, Cloudflare Workers, Durable Objects and Workers AI.

## Why a phone call

Most voice agents are assistants that wait for you to talk. Crossed Line turns that around. The characters talk to each other, and you choose when to break in. Interrupting is the core mechanic, not an edge case:

- If you cut in while Gus is lying, he slips and gives away a piece of the truth.
- If you stay silent for a while, they carry on talking, and sometimes say more than they should.
- Call back and they recognize your number. A lie told on the first call doesn't work twice.

## How it works

```
Caller ──PSTN──> Twilio number ──POST /voice──> Worker (budget check, signed TwiML)
                                  │
                                  └─ <Connect><ConversationRelay url="wss://.../ws?token=...">
                                                         │
Twilio STT/TTS (ElevenLabs voices) <──WebSocket──> CallSession Durable Object (one per call)
                                                         │
                         ┌───────────────────────────────┼──────────────────────────┐
                    Game engine (engine.ts)        Workers AI (Llama 3.3 70B,   CallerMemory DO
                    intents, clues, endings        8B fallback, streamed)       (hashed number)
                    decided in code                                              + Budget DO
```

- **`/voice`** checks the daily minute budget, then returns TwiML that connects the call to ConversationRelay. The WebSocket URL carries an HMAC-signed token, so only Twilio's session can open it. It also sets speech hints for the cast and place names.
- **`CallSession`** (a Durable Object, one per call) runs the call. It streams text tokens back to Twilio and switches voices between Gus, Wren and the operator with `language` messages. It handles `interrupt` events (with a generation counter, so a stale line never plays) and `dtmf`, and keeps a silence timer so the scene keeps moving when you say nothing.
- **The engine decides the story; the model only voices it.** Clue reveals, trust, threats and the four endings are decided in TypeScript from the caller's intent. The LLM writes the next line within those limits. That keeps the mystery fair and solvable, and keeps the model from inventing endings.
- **Output filter.** Every generated clause is checked against a list of secrets the characters must not reveal yet. A blocked clause is replaced by an in-character "Never mind." rather than cut off mid-word.
- **`CallerMemory`** stores clues found, endings reached and flags, keyed by a SHA-256 hash of the caller's number. Raw numbers are never stored.
- **`Budget`** reserves the maximum call length up front and refunds the unused time when the call ends. That caps spend per day (`DAILY_MINUTES`) and per call (`MAX_CALL_SECONDS`).

### Latency

Measured from Workers AI in the same Worker, time to first token:

| Path | Time to first token |
|---|---|
| Scripted line (no model) | ~70 ms |
| Llama 3.1 8B (fast) | 125–210 ms |
| Llama 3.3 70B (fast) | 350–430 ms |

Lines are streamed clause by clause, so the caller hears speech before the full line is generated. If the 70B model hasn't produced a token within 1.2 s, the call falls back to 8B.

## Run it

```bash
npm install
npx wrangler secret put WS_SECRET      # any long random string
npx wrangler deploy
```

Point a Twilio number's voice webhook (HTTP POST) at `https://<your-worker>/voice`. ConversationRelay must be enabled on the account.

### Without a phone

```bash
# Text simulator: plays a scripted caller through the engine
npm run sim -- sim/call1.txt

# Fake ConversationRelay client against a deployed Worker
node --dns-result-order=ipv4first sim/relay.mjs https://<your-worker> +15550001111 "hello?|who is the duchess"
```

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MAX_CALL_SECONDS` | 360 | Hard limit per call; the scene resolves or ends on a cliffhanger |
| `DAILY_MINUTES` | 60 | Total call minutes per day across all callers |
| `LLM_MODEL` | Llama 3.3 70B fast | Main model |
| `LLM_FALLBACK_MODEL` | Llama 3.1 8B fast | Used on a slow first token |

## Privacy

Caller numbers are hashed before storage. No audio or transcripts are stored. The characters are fictional. If a caller sincerely asks whether they are talking to an AI, the characters deflect twice in-story, then break character and say it is a game with AI voices. If a caller sounds in danger, an operator voice steps out of the story, points them to their local emergency number and ends the game.

## License

MIT
