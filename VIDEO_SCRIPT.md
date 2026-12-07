# Crossed Line: demo video script (target 2:50)

Format: screen recording of a phone on speaker plus a live transcript panel.
Transcript panel colours: Gus amber, Wren teal, Caller white, system events grey.
All dialogue below is the real call, recorded live. The caller's lines are a guide; the characters' lines will vary slightly from take to take. Record several takes and keep the cleanest.

Lines that must hit for the demo path (all in `crossed_line.json`):
call 1 boiler lie interrupted (c1), silence fill (c3), hang up;
call 2 default memory variant, tag seed, envelope hint, silence breaking point (c5), tag (c6), suggest truth, ending e4.

---

## 0:00 to 0:20 | Cold open: the overheard line

| Time | Audio | On screen |
|---|---|---|
| 0:00 | Dial tone, two rings, click. Straight in, no greeting. | Phone dialling a real number. Text: **"A real phone call. Recorded live."** |
| 0:02 | GUS: "Is she still breathing?" | Text: **"3:04 a.m. You've landed on a crossed line."** |
| 0:04 | WREN: "Yes. Loudly. I think she's furious with me." | |
| 0:07 | GUS: "Keep her quiet. The courier comes at six." | |
| 0:10 | WREN: "Gus, she weighs as much as I do. I can't lift her alone." | Text: **"Two AI characters. Two voices. One phone line."** |
| 0:14 | GUS: "We've been over this. Five o'clock. Back stairs. The van." | |
| 0:17 | WREN: "And if Mr Crane wakes up?" | |

## 0:20 to 0:55 | Discovered, interrupted, slip

| Time | Audio | On screen |
|---|---|---|
| 0:20 | CALLER (cutting in over Gus's next line): "Hello? Who's lifting who?" | Text: **"They don't know you're there. Until you speak."** |
| 0:23 | GUS: "Who's this? Who gave you this number?" | Grey event: `phase: overheard -> discovered (suspicion)` |
| 0:27 | GUS: "Night cleaning crew, pal. She's the old boil..." | |
| 0:30 | CALLER (interrupting): "A boiler that breathes?" | Text: **"Interrupt them mid-lie."** Grey event: `interrupted: gus said "She's the old boil"` |
| 0:32 | GUS: "Boilers breathe. Old ones do. Right..." | |
| 0:35 | WREN: "Gus, a boiler doesn't eat lettuce. She's a tortoise! The Duchess. A hundred and four." | Grey event: `slip -> clue c1_duchess unlocked` |
| 0:40 | GUS: "Wren!" | Text: **"Cut in at the right moment and they slip."** |
| 0:42 | CALLER says nothing. Four seconds of silence. | Visible timer counting 1, 2, 3, 4. Text: **"Or say nothing. Nervous people fill silence."** |
| 0:47 | WREN: "Okay, so, Pellow Point Sanctuary. In Marigold. That's the laundry van." | Grey event: `silence 4s -> clue c3_route unlocked` |
| 0:52 | CALLER: "Good luck." Hangs up. | Grey event: `call ended, state saved (caller hash, 2 clues, trust 0)` |

## 0:55 to 1:55 | Call back: they remember

| Time | Audio | On screen |
|---|---|---|
| 0:55 | Redial. One ring. | Text: **"Call back from the same phone."** |
| 0:58 | WREN: "It's you. Gus, it's the tortoise person." | Text: **"4:10 a.m. They remember you."** |
| 1:01 | GUS: "You hung up on us, pal. Are you with Crane or not?" | |
| 1:04 | GUS: "You know about the van. If Marigold gets stopped, I'll know who." | Grey event: `call 2, memory variant: default + memory c3_route` |
| 1:07 | WREN: "I polished her little brass tag for the trip. She looks very official." | |
| 1:10 | CALLER: "Wren, can you trust Gus?" | |
| 1:12 | WREN: "He's been odd since Crane gave him an envelope. It had a C on it." | Grey event: `flag envelope_hinted` |
| 1:16 | CALLER: "Gus. How do you know the courier comes at exactly six?" | |
| 1:20 | GUS: "Because he told me. Personally. Never mind why." | |
| 1:23 | CALLER stays silent. Four seconds. | Timer 1, 2, 3, 4. |
| 1:27 | GUS (quietly): "Five hundred pounds. To crate her by six. It's in my coat." | Grey event: `breaking point -> clue c5_envelope`. Text: **"Every secret lives in data, not in the model's imagination."** |
| 1:33 | WREN: "Gus!" | |
| 1:34 | CALLER: "Wren, what does the tag say?" | |
| 1:37 | WREN: "Property of the Town of Gullhaven, 1922." | Grey event: `clue c6_tag` |
| 1:41 | CALLER: "Then she was never his to sell. Give the money back and show the courier the tag." | Grey event: `intent suggest_truth -> ending e4_town_property` |
| 1:46 | GUS: "Right. Envelope goes back. Courier gets the tag read to him. Loudly." | |
| 1:50 | WREN: "She belongs to Gullhaven. She always did. Thank you, stranger." | |
| 1:53 | GUS: "If anyone asks, this line was never crossed." Click. | |

## 1:55 to 2:05 | Title card

| Time | Audio | On screen |
|---|---|---|
| 1:55 | Soft dial tone. | **CROSSED LINE** |
| 1:58 | | **"Every call is a 3-minute scene. 4 endings. Call back and they remember."** |
| 2:02 | | **"You found: Property of the Town (1 of 4)"** |

## 2:05 to 2:30 | Architecture (voice-over, about 20 s)

Diagram animates left to right while the voice-over plays.

```
Phone -> Twilio Voice -> ConversationRelay (speech-to-text, TTS, barge-in)
      <-> WebSocket <-> Cloudflare Worker -> Durable Object (one per call)
              Durable Object: scenario state machine, clue engine,
              name allowlist, caller memory in SQLite (hashed number)
              -> LLM (streaming tokens) -> back to ConversationRelay, voice switched per line
```

Voice-over:
"Twilio ConversationRelay handles speech and barge-in, and streams over a WebSocket to a Cloudflare Durable Object, one per call.
When you interrupt, ConversationRelay tells us exactly how much of the line you heard, and the state machine decides what slips.
The scenario file holds every secret, lie and ending. The language model only chooses the words, streamed token by token, with each line switched to the right voice.
Callers are remembered by a hashed number, never the number itself."

| Time | On screen |
|---|---|
| 2:08 | Highlight ConversationRelay box. Text: **"interruptible + utteranceUntilInterrupted"** |
| 2:14 | Highlight Durable Object box. Text: **"Truth in data: clues, lies, endings decided in code"** |
| 2:20 | Highlight LLM arrow. Text: **"Streaming tokens, short first clause"** |
| 2:25 | Big figure: **"Caller stops talking to first audio: [XXX] ms median (p90 [YYY] ms, n = [N] turns)"** |

Measure before recording: time from ConversationRelay `prompt` message received to first `text` token sent back, plus TTS start as seen on the call. Fill in the median, p90 and turn count from the logs.

## 2:30 to 2:50 | Why it matters and call to action

Voice-over:
"No app, no screen. Anyone with any phone can play a story that listens back, where how and when you talk changes what happens. Call it yourself. Interrupt them."

| Time | On screen |
|---|---|
| 2:30 | Split screen: the four ending names, two greyed out, two lit. |
| 2:40 | **"Call: +1 [NUMBER]"** large, centred. |
| 2:45 | **"Built on Twilio ConversationRelay + Cloudflare Durable Objects"** and the repo URL. |
| 2:50 | End. |

---

## Recording notes

- The phone number and the live call must be visible and audible inside the first 10 to 15 seconds (rules).
- Keep the caller's voice clearly audible; record the call from the Twilio side as well for clean audio, then sync.
- Grey event captions come from the Durable Object's debug log, overlaid in editing. Do not fake events that did not happen in the take.
- If a take drifts (a character says something different), keep it if the clue events still fire; update the captions to match the real audio.
- Total runtime must stay under 3:00. Cut the 2:30 section first if long.
