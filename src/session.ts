// One Durable Object per phone call. Holds the ConversationRelay WebSocket, runs the
// game engine, streams LLM text to Twilio clause by clause, switches the TTS voice when
// the speaker changes, and enforces the per-call time limit.
import type { Env } from "./index.ts";
import { hashCaller } from "./index.ts";
import { Game, type Turn, type Line } from "./engine.ts";
import { EMPTY, type CallerState } from "./memory.ts";
import { streamChat } from "./llm.ts";
import { voiceFor } from "./cast.ts";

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
      this.send({ type: "end", handoffData: JSON.stringify({ reason: "time" }) });
      await this.finish("time");
    }
  }

  private send(m: unknown) {
    try { this.ws?.send(JSON.stringify(m)); } catch { /* socket gone */ }
  }

  private async onMessage(raw: string) {
    const m = JSON.parse(raw);
    switch (m.type) {
      case "setup": return this.onSetup(m);
      case "prompt": if (m.last !== false) return this.onPrompt(String(m.voicePrompt ?? ""));
        return;
      case "interrupt": return this.onInterrupt(String(m.utteranceUntilInterrupt ?? ""));
      case "dtmf": return this.onPrompt(`[pressed ${m.digit}]`);
      case "error": console.log("relay error", m.description); return;
    }
  }

  private async onSetup(m: { from?: string }) {
    this.startedAt = Date.now();
    this.callerKey = await hashCaller(String(m.from ?? "unknown"));
    const mem = this.env.CALLER.get(this.env.CALLER.idFromName(this.callerKey));
    const prior = (await (await mem.fetch("https://mem/")).json<CallerState>()) ?? EMPTY;
    this.game = new Game(prior);
    await this.state.storage.setAlarm(Date.now() + Number(this.env.MAX_CALL_SECONDS) * 1000);
    await this.play(this.game.opening());
  }

  private async onPrompt(text: string) {
    if (!this.game || this.ended) return;
    this.clearSilence();
    this.gen++;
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
    this.game?.onInterrupt(heard);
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
      if (turn.end && g === this.gen) {
        this.send({ type: "end", handoffData: JSON.stringify({ reason: "ending" }) });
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
    this.send({ type: "text", token: line.text, last: true });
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
        this.send({ type: "text", token: clean, last: final });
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
    return out;
  }

  private armSilence(g: number) {
    this.clearSilence();
    this.silenceTimer = setTimeout(async () => {
      if (g !== this.gen || this.busy || this.ended || !this.game) return;
      const t = this.game.onSilence();
      if (t) { this.gen++; await this.play(t); }
    }, SILENCE_MS + this.game!.lastSpeechMs());
  }

  private clearSilence() {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  private async finish(reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.clearSilence();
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
