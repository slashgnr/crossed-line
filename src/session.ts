// One Durable Object per phone call. Holds the ConversationRelay WebSocket, runs the
// game engine, streams LLM text to Twilio clause by clause, switches the TTS voice when
// the speaker changes, and enforces the per-call time limit.
import type { Env } from "./index.ts";
import { hashCaller } from "./index.ts";
import { Game, type Turn, type Line } from "./engine.ts";
import { EMPTY, type CallerState } from "./memory.ts";
import { streamChat } from "./llm.ts";
import { voiceFor } from "./cast.ts";
import { BROWSER_CALLER } from "./ops.ts";

const SILENCE_MS = 4500;
const FALLBACK: Line = { speaker: "operator", text: "The line crackles. Say that again?" };

export class CallSession {
  private ws?: WebSocket;
  private game?: Game;
  private callerKey = "";
  private startedAt = 0;
  private voice = "";
  private busy = false; // a reply is being produced
  private gen = 0; // bumps on interrupt so stale streams stop
  private silenceTimer?: ReturnType<typeof setTimeout>;
  private ended = false;
  private demo = false; // the operator's own demo number: full event log + call recording
  private callSid = "";
  private promptAt = 0; // when the caller's last utterance arrived, for latency
  private last = "";    // last logged game snapshot, to log only changes

  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(req: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.ws = server;
    server.addEventListener("message", (e) => this.onMessage(String(e.data)).catch((err) => console.log("msg error", String(err))));
    server.addEventListener("close", () => this.finish("closed"));
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    // Hard per-call limit.
    if (!this.ended && this.game) {
      const r = this.game.resolveCall3();
      if (r) { this.gen++; await this.play(r); if (this.ended) return; }
      await this.speak(this.game.timeUp(), this.gen);
      await this.endAfterSpeech("time");
      await this.finish("time");
    }
  }

  // When the queued speech should have finished playing (estimate: ~14 characters a second
  // plus a short gap per line). Twilio gives no playback-done signal for text, and an
  // "end" message cuts off whatever is still queued.
  private speechUntil = 0;
  private queueSpeech(text: string) {
    if (!text) return;
    this.speechUntil = Math.max(Date.now(), this.speechUntil) + (text.length / 14) * 1000 + 350;
  }
  private async endAfterSpeech(reason: string) {
    const wait = Math.min(30_000, Math.max(0, this.speechUntil - Date.now()) + 800);
    await new Promise((r) => setTimeout(r, wait));
    this.send({ type: "end", handoffData: JSON.stringify({ reason }) });
  }

  private send(m: unknown) {
    try { this.ws?.send(JSON.stringify(m)); } catch { /* socket gone */ }
  }

  private async onMessage(raw: string) {
    const m = JSON.parse(raw);
    switch (m.type) {
      case "setup": return this.onSetup(m);
      case "prompt": if (m.last !== false) return this.onPrompt(String(m.voicePrompt ?? ""));
        this.clearSilence(); // the caller is mid-sentence: not a silence
        return;
      case "interrupt": return this.onInterrupt(String(m.utteranceUntilInterrupt ?? ""));
      case "dtmf": return this.onPrompt(`[pressed ${m.digit}]`);
      case "error": console.log("relay error", m.description); return;
    }
  }

  // One JSON line per event. Every call logs latency only; the operator's demo number
  // also logs what was said and how the game state moved, for the video captions.
  private log(ev: string, data: Record<string, unknown> = {}, demoOnly = true) {
    if (demoOnly && !this.demo) return;
    console.log(JSON.stringify({ ev, t: this.startedAt ? Date.now() - this.startedAt : 0, ...data }));
  }

  private trace() {
    if (!this.demo || !this.game) return;
    const s = JSON.stringify(this.game.snapshot());
    if (s !== this.last) { this.log("state", JSON.parse(s)); this.last = s; }
  }

  private async onSetup(m: { from?: string; callSid?: string }) {
    this.startedAt = Date.now();
    this.callSid = String(m.callSid ?? "");
    this.callerKey = await hashCaller(String(m.from ?? "unknown"));
    // Demo callers: the operator's phone (by hash) and the scripted test caller.
    const demoHashes = (this.env.DEMO_CALLER_HASH ?? "").split(",").filter(Boolean);
    if (this.env.DEMO_NUMBER) demoHashes.push(await hashCaller(this.env.DEMO_NUMBER));
    demoHashes.push(await hashCaller(`client:${BROWSER_CALLER}`)); // the browser test caller
    this.demo = demoHashes.includes(this.callerKey);
    if (this.demo) this.state.waitUntil(this.startRecording());
    const mem = this.env.CALLER.get(this.env.CALLER.idFromName(this.callerKey));
    const prior = (await (await mem.fetch("https://mem/")).json<CallerState>()) ?? EMPTY;
    this.game = new Game(prior);
    await this.state.storage.setAlarm(Date.now() + Number(this.env.MAX_CALL_SECONDS) * 1000);
    this.log("setup", { call: this.game.snapshot().call });
    this.trace();
    await this.play(this.game.opening());
  }

  // Dual-channel recording on Twilio's side, demo number only. Needs a Twilio API key
  // set as Worker secrets; without them it does nothing.
  private async startRecording() {
    const e = this.env;
    if (!e.TWILIO_ACCOUNT_SID || !e.TWILIO_API_KEY_SID || !e.TWILIO_API_KEY_SECRET || !this.callSid) return;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${e.TWILIO_ACCOUNT_SID}/Calls/${this.callSid}/Recordings.json`;
    const auth = "Basic " + btoa(`${e.TWILIO_API_KEY_SID}:${e.TWILIO_API_KEY_SECRET}`);
    const r = await fetch(url, { method: "POST", headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" }, body: "RecordingChannels=dual&RecordingTrack=both" });
    this.log("recording", { status: r.status });
  }

  private async onPrompt(text: string) {
    if (!this.game || this.ended) return;
    this.clearSilence();
    this.gen++;
    this.promptAt = Date.now();
    this.log("caller", { text });
    const turn = this.game.onPrompt(text);
    if (!turn.end && this.game.cliffhangerDue()) {
      await this.play({ scripted: turn.scripted, generate: turn.generate });
      await this.play(this.game.cliffhanger());
      return;
    }
    await this.play(turn);
  }

  private onInterrupt(heard: string) {
    this.gen++; // stop whatever is streaming
    this.speechUntil = 0; // the caller cut in, so the queue was dropped
    this.log("interrupted", { heard });
    this.game?.onInterrupt(heard);
    this.trace();
  }

  private async play(turn: Turn) {
    const g = this.gen;
    this.busy = true;
    this.game?.beginBatch();
    try {
      for (const line of turn.scripted ?? []) {
        if (g !== this.gen) return;
        await this.speak(line, g);
      }
      if (turn.generate && g === this.gen) {
        let said = "";
        try {
          said = await this.streamLine(turn.generate.speaker, turn.generate.messages, g);
        } catch {
          await this.speak(this.game!.fallback(), g);
        }
        if (said) this.game!.onGenerated(turn.generate.speaker, said);
      }
      this.trace();
      if (turn.end && g === this.gen) {
        await this.endAfterSpeech("ending");
        await this.finish("ending");
        return;
      }
    } finally {
      this.busy = false;
    }
    if (g === this.gen) this.armSilence(g);
  }

  private async setVoice(speaker: string) {
    const v = voiceFor(speaker);
    if (v === this.voice) return;
    this.voice = v;
    this.send({ type: "language", ttsLanguage: "en-US", ttsProvider: "ElevenLabs", voice: v });
  }

  private async speak(line: Line, g: number) {
    if (g !== this.gen) return;
    await this.setVoice(line.speaker);
    this.firstAudio();
    this.send({ type: "text", token: line.text, last: true });
    this.queueSpeech(line.text);
    this.log("line", { speaker: line.speaker, text: line.text, scripted: true });
    this.game?.onSpoken(line);
  }

  // Streams one character's line. Text is released clause by clause after the engine's
  // filter checks it, so the caller hears the first words quickly but never hears an
  // invented name or a leaked secret.
  private async streamLine(speaker: string, messages: import("./llm.ts").Msg[], g: number): Promise<string> {
    await this.setVoice(speaker);
    let buf = "";
    let out = "";
    let blocked = false;
    // Returns false when the clause was blocked: the line is closed off in character
    // instead of leaving the caller with half a sentence.
    const flush = (final: boolean): boolean => {
      const had = buf.trim().length > 0;
      const clean = this.game!.filter(speaker, buf);
      buf = "";
      if (clean) {
        this.firstAudio();
        this.send({ type: "text", token: clean, last: final });
        this.queueSpeech(clean);
        out += clean;
        return true;
      }
      if (had && out) {
        this.send({ type: "text", token: "Never mind.", last: true });
        out += "Never mind.";
        blocked = true;
        return false;
      }
      if (final && out) this.send({ type: "text", token: "", last: true });
      return !had;
    };
    for await (const piece of streamChat(this.env, messages)) {
      if (g !== this.gen) return out;
      buf += piece;
      if (/[.!?,;:]\s*$/.test(buf) && buf.length > 12 && !flush(false)) break;
    }
    if (g !== this.gen) return out;
    if (!blocked) flush(true);
    if (!out) throw new Error("empty");
    this.log("line", { speaker, text: out, scripted: false });
    return out;
  }

  // Time from the caller's utterance arriving to our first text going back to Twilio.
  private firstAudio() {
    if (!this.promptAt) return;
    this.log("latency", { ms: Date.now() - this.promptAt }, false);
    this.promptAt = 0;
  }

  private armSilence(g: number) {
    this.clearSilence();
    this.silenceTimer = setTimeout(async () => {
      if (g !== this.gen || this.busy || this.ended || !this.game) return;
      const t = this.game.onSilence();
      if (t) { this.gen++; this.log("silence", {}); await this.play(t); }
      // Count the silence from when the queued lines finish playing, not from when they were sent.
    }, SILENCE_MS + Math.max(0, this.speechUntil - Date.now()));
  }

  private clearSilence() {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  private async finish(reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.clearSilence();
    this.log("end", { reason });
    await this.state.storage.deleteAlarm();
    const seconds = this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0;
    const budget = this.env.BUDGET.get(this.env.BUDGET.idFromName("global"));
    await budget.fetch("https://budget/refund", { method: "POST", body: JSON.stringify({ seconds }) });
    if (this.game && this.callerKey) {
      const mem = this.env.CALLER.get(this.env.CALLER.idFromName(this.callerKey));
      await mem.fetch("https://mem/", { method: "PUT", body: JSON.stringify(this.game.save(reason)) });
    }
  }
}

export { FALLBACK };
