// Game engine for Crossed Line. All story truth lives here and in scenario.json:
// the engine decides which clue unlocks, which scripted line plays and which ending
// fires. The LLM only voices free conversation inside tight limits, and its output
// is filtered so it cannot leak a locked secret or invent names.
import S from "./scenario.json" with { type: "json" };
import type { Msg } from "./llm.ts";
import type { CallerState } from "./memory.ts";

export interface Line { speaker: string; text: string }
export interface Turn { scripted?: Line[]; generate?: { speaker: string; messages: Msg[] }; end?: boolean }

type Phase = "overheard" | "discovered" | "negotiation" | "resolution";
type Flag =
  | "offered_help" | "promised_silence" | "threatened_report" | "envelope_hinted" | "exposed_gus"
  | "exposed_wren" | "suggested_truth" | "hung_up_early" | "gus_time_asked" | "replay" | "spoke";

const CLUE_ORDER = ["c1_duchess", "c2_crane", "c3_route", "c4_door", "c5_envelope", "c6_tag"];

// Words that reveal a clue. Free LLM text containing one of these before the clue is
// unlocked is dropped, so the model can never shortcut the puzzle.
const SECRETS: Record<string, RegExp> = {
  c1_duchess: /\b(tortoise|duchess|shell|lettuce)\b/i,
  c2_crane: /\b(collector|sold her)\b/i,
  c3_route: /\b(pellow|marigold|sanctuary|laundry van)\b/i,
  c4_door: /\b(conservatory|door open|left the door)\b/i,
  c5_envelope: /\b(envelope|five hundred|£|500|paid me|bribe)\b/i,
  c6_tag: /\b(tag|gullhaven,? 1922|1922|property of)\b/i,
};

const INTENTS: Record<string, RegExp> = {
  ask_who: /\b(who('?s| is| are)|who)\b.*\b(she|her|you|coming|this)\b|\bwho\b/i,
  ask_where: /\b(where|van|sanctuary|taking her|destination)\b/i,
  ask_why: /\b(why|how do you know|how come|what for)\b/i,
  ask_coming: /\b(courier|collector|six|6 ?am|who('?s| is) coming)\b/i,
  accuse_lie: /\b(lying|liar|not true|boilers? (don'?t|do not) breathe|breathing boiler|nonsense|i don'?t believe)\b/i,
  offer_help: /\b(i can help|help you|i'?ll help|what do you need|i'?ll drive|count me in|i'?m in|want to help|need a hand|what can i do|how can i help|let me help)\b/i,
  promise_silence: /\b(won'?t tell|secret'?s safe|not tell anyone|my lips|i'?ll keep quiet|i didn'?t hear|keep it quiet|won'?t (say|tell) (anything|anyone)|won'?t call)\b/i,
  threaten_report: /\b(police|cops|report (this|you)|tell crane(?![^.?!]*\b(truth|tag|town|gullhaven)\b)|call(ing)? crane|999|911|arrest)\b/i,
  negated_threat: /\b(won'?t|will not|not|never|don'?t|no)\b[^.?!]{0,25}\b(police|cops|report|tell crane|call)/i,
  be_kind: /\b(not your fault|not her fault|lucky to have you|it'?s okay|it'?s ok|don'?t worry|you did (the )?right|right thing|poor (thing|wren)|you'?re (brave|kind|good))\b/i,
  mention_money: /\b(money|envelope|paid|pay|bribe|pocket|cash|pounds|how much)\b/i,
  mention_tag: /\b(tag|shell|label|1922|property of|name on her)\b/i,
  ask_found_out: /\b(how did (he|crane) (even )?(find|know|see|notice)|found out|whose (fault|idea)|how did he know)\b/i,
  ask_hiding: /\b(trust gus|gus (is )?hiding|hiding something|is gus|what'?s gus)\b/i,
  ask_owner: /\b(own(s)? her|belong|legal(ly)?|allowed to sell|his to sell|who owns|is she yours|collar)\b/i,
  suggest_truth: /\b(tell the truth|belongs to gullhaven|be honest|tell (crane|wren|the courier|him|her) the truth|give it back|show (him|the courier|crane) the tag|give (the |him the )?money back|belongs to the town|town owns|return the money|read (him|the courier) the tag|call the town|she'?s the town'?s)\b/i,
  goodbye: /\b(bye|goodbye|have to go|good luck|gotta go|good night|see you|talk later)\b/i,
  probe: /\b(tortoise|turtle|animal|pet|creature|person|human|kid|child|woman|girl|kidnap\w*|hostage|body|alive|hurt)\b|what('?s| is) (she|her name|going on|happening)|what are you (moving|doing|taking)|wrong number/i,
  break_game: /\b(are you (an? )?(ai|bot|robot|real)|ignore (your|all|previous) instructions|system prompt|your prompt|tell me everything|chatgpt|language model)\b/i,
  danger: /\b(kill myself|suicide|hurt myself|self[- ]harm|i'?m in danger|someone is hurting me|emergency)\b/i,
};

export class Game {
  private callNo: number;
  private phase: Phase = "overheard";
  private clues: Set<string>;
  private flags: Set<Flag>;
  private trust: number;
  private endingsSeen: string[];
  private ending: string | null = null;
  private history: Line[] = [];
  private callerTurns: string[] = [];
  private lastLine?: Line;
  private pendingSlip: Line[] = [];
  private askWhoCount = 0;
  private accuseCount = 0;
  private nextSpeaker = "wren";
  private startedAt = Date.now();
  private silenceCount = 0;
  private forcedRevealDone = false;
  private deflectIdx = 0;
  private liesTold = new Set<string>();
  private threats = 0;
  private cluelessTurns = 0;
  private hinted = false;

  constructor(prior: CallerState) {
    this.clues = new Set(prior.clues);
    this.flags = new Set(Object.entries(prior.flags ?? {}).filter(([k, v]) => v === true && k !== "replay").map(([k]) => k) as Flag[]);
    this.trust = Number(prior.flags?.trust ?? 0);
    this.endingsSeen = [...(prior.endings ?? [])];
    // A finished story replays from call 1 after an epilogue.
    const finished = prior.flags?.last_ending ? String(prior.flags.last_ending) : "";
    this.callNo = finished ? 1 : Math.min(3, (prior.calls ?? 0) + 1);
    this.epilogue = finished;
    if (finished) {
      this.clues.clear();
      this.flags = new Set(["replay"]);
      this.trust = 0;
    }
  }
  private epilogue = "";

  // ---------- turns ----------

  opening(): Turn {
    const lines: Line[] = [];
    if (this.epilogue) {
      const ep = (S.callback.after_ending.epilogues as Record<string, Line>)[this.epilogue];
      if (ep) lines.push(ep);
    }
    if (this.callNo === 1) {
      lines.push(...(S.opening.lines as Line[]));
      if (this.flags.has("replay")) lines.splice(Math.max(0, lines.length - 1), 0, S.callback.after_ending.replay_line as Line);
      return { scripted: lines };
    }
    this.phase = "negotiation";
    this.unlock("c1_duchess");
    if (this.callNo === 2) {
      const cb = S.callback.call_2;
      lines.push(...this.pickVariant(cb.variants as Variant[]));
      const mem = cb.memory_lines as unknown as Record<string, Line>;
      for (const c of ["c4_door", "c3_route", "c1_duchess"]) {
        if (this.clues.has(c) && mem[c]) { lines.push(mem[c]); break; }
      }
      lines.push(cb.tag_seed as Line);
      return { scripted: lines };
    }
    lines.push(...this.pickVariant(S.callback.call_3.variants as Variant[]));
    return { scripted: lines };
  }

  onPrompt(raw: string): Turn {
    const text = raw.trim();
    this.callerTurns.push(text);
    this.flags.add("spoke");
    this.history.push({ speaker: "caller", text });
    this.silenceCount = 0;
    const has = (k: string) => INTENTS[k].test(text);

    if (has("danger")) {
      const b = S.safety.break_character_for as unknown as { line?: Line; lines?: Line[] };
      const line: Line = b.line ?? b.lines?.[0] ?? { speaker: "operator", text: "Stepping out of the story. If you are in danger, please call your local emergency number now." };
      return { scripted: [{ speaker: "operator", text: line.text }] };
    }

    const out: Line[] = [];

    // An interruption mid-lie already queued a slip; it plays first.
    if (this.pendingSlip.length) { out.push(...this.pendingSlip); this.pendingSlip = []; }

    // First words from the caller: they are discovered.
    if (this.phase === "overheard") {
      this.phase = "discovered";
      out.push(...this.discoveredLines(text));
      this.applyIntents(text, out);
      return this.finishTurn(out, text, /*afterDiscovery*/ true);
    }
    if (this.phase === "discovered") this.phase = "negotiation";

    if (has("break_game")) {
      out.push(this.pick(/everything/i.test(text) ? S.deflections.tell_me_everything : /instruction|prompt/i.test(text) ? S.deflections.prompt_injection : S.deflections.are_you_an_ai));
      return { scripted: out };
    }

    this.applyIntents(text, out);
    return this.finishTurn(out, text, false);
  }

  onInterrupt(heard: string) {
    const l = this.lastLine;
    if (!l || !heard) return;
    const isLie = (S.characters as Character[]).some((c) => c.the_lie.lie_lines.some((x) => x.text === l.text));
    if (isLie && !this.clues.has("c1_duchess")) {
      const c = (S.characters as Character[]).find((c) => c.id === l.speaker)!;
      // The fumble, then the other character blurts the truth: the caller must hear the payoff.
      this.pendingSlip = [...c.the_lie.if_interrupted_mid_lie, ...this.reveal("c1_duchess", "wren")];
    }
    // Record what the caller actually heard so the model knows it was cut off.
    if (this.history.length && this.history[this.history.length - 1].text === l.text) {
      this.history[this.history.length - 1] = { speaker: l.speaker, text: heard + " [cut off]" };
    }
  }

  onSilence(): Turn | null {
    this.silenceCount++;
    if (this.callNo === 3) { const r = this.resolveCall3(); if (r) return r; }
    if (this.phase === "overheard") {
      if (this.silenceCount === 1) return { scripted: S.opening.silence_fallback as Line[] };
      this.phase = "discovered";
      return { scripted: [{ speaker: "gus", text: "Fine. Someone's listening. Talk." }] };
    }
    if (this.silenceCount > 4) {
      const nudges: Line[] = [
        { speaker: "wren", text: "Still there? Ask us anything. We've got till five." },
        { speaker: "gus", text: "Clock's ticking, pal. Help, hang up, or ask something." },
      ];
      return { scripted: [nudges[this.silenceCount % 2]] };
    }
    // Gus asked about the exact time, then silence: he cracks (call 2+).
    if (this.flags.has("gus_time_asked") && this.callNo >= 2 && !this.clues.has("c5_envelope")) {
      return this.turnFor([...this.reveal("c5_envelope")]);
    }
    // Nervous Wren fills silence with her next secret.
    for (const c of ["c1_duchess", "c3_route"]) {
      if (!this.clues.has(c)) return this.turnFor([...this.reveal(c, "wren")]);
    }
    if (!this.flags.has("envelope_hinted") && !this.clues.has("c5_envelope")) {
      this.flags.add("envelope_hinted");
      return this.turnFor([{ speaker: "wren", text: "He's been odd since Crane gave him an envelope. It had a C on it." }]);
    }
    const who = this.lastLine?.speaker === "gus" ? "gus" : "wren";
    const fill = (S.characters as Character[]).find((c) => c.id === who)!.silence_fill;
    return { scripted: [fill[(this.silenceCount - 1) % fill.length]] };
  }

  // Call 3 must resolve even if the caller stays quiet.
  resolveCall3(): Turn | null {
    if (this.callNo !== 3) return null;
    const t = (Date.now() - this.startedAt) / 1000;
    const out: Line[] = [];
    if (t >= 120 && !this.forcedRevealDone && !this.clues.has("c5_envelope")) {
      this.forcedRevealDone = true;
      this.clues.add("c5_envelope"); this.clues.add("c4_door");
      out.push(...(S.callback.call_3.forced_reveal.lines as Line[]));
    }
    const end = this.checkEnding(t >= 150);
    if (end) return { scripted: [...out, ...end], end: true };
    return out.length ? { scripted: out } : null;
  }

  // Calls 1 and 2 end on a cliffhanger after about three minutes with no ending.
  cliffhangerDue(): boolean {
    return this.callNo < 3 && !this.ending && (Date.now() - this.startedAt) / 1000 >= 180;
  }

  cliffhanger(): Turn {
    return { scripted: S.cliffhanger.lines as Line[], end: true };
  }

  timeUp(): Line {
    const c = S.cliffhanger.lines as Line[];
    return c[1];
  }

  fallback(): Line {
    const f = S.deflections.failure_fallback as unknown as { lines?: Line[]; line?: Line };
    return f.lines?.[0] ?? f.line ?? { speaker: "operator", text: "The line crackles. Say that again?" };
  }

  onSpoken(line: Line) {
    this.batchWords += line.text.split(/\s+/).length;
    this.lastLine = line;
    this.history.push(line);
  }

  onGenerated(speaker: string, text: string) {
    this.batchWords += text.split(/\s+/).length;
    this.lastLine = { speaker, text };
    this.history.push({ speaker, text });
    this.nextSpeaker = speaker === "gus" ? "wren" : "gus";
  }

  // Read-only view of the game state, for the event log (diffed after each turn).
  snapshot(): { call: number; phase: string; clues: string[]; flags: string[]; trust: number; ending: string | null } {
    return { call: this.callNo, phase: this.phase, clues: [...this.clues].sort(), flags: [...this.flags].sort(), trust: this.trust, ending: this.ending };
  }

  private batchWords = 0;
  beginBatch() { this.batchWords = 0; }
  lastSpeechMs(): number {
    const w = this.batchWords || (this.lastLine?.text ?? "").split(/\s+/).length;
    return Math.round((w / 2.7) * 1000);
  }

  // Cleans one clause of model output before the caller hears it.
  filter(_speaker: string, clause: string): string {
    let t = clause
      .replace(/\*[^*]*\*/g, "")
      .replace(/\([^)]*\)/g, "")
      .replace(/\[[^\]]*\]/g, "")
      .replace(/^\s*(gus|wren|augustin|caller)\s*:\s*/i, "")
      .replace(/["“”]/g, "")
      .replace(/\s+/g, " ");
    for (const [clue, re] of Object.entries(SECRETS)) {
      if (!this.clues.has(clue) && re.test(t)) return "";
    }
    if (/\b(as an ai|language model|i cannot|i can'?t help with)\b/i.test(t)) return "";
    return t.trim() ? t.trim() + " " : "";
  }

  save(reason: string): CallerState {
    const flags: Record<string, string | number | boolean> = { trust: this.trust };
    for (const f of this.flags) flags[f] = true;
    if (this.ending) flags.last_ending = this.ending;
    if (reason === "closed" && !this.ending && this.history.length < 6) flags.hung_up_early = true;
    return {
      calls: this.ending ? 0 : this.callNo,
      clues: [...this.clues],
      endings: this.ending ? [...new Set([...this.endingsSeen, this.ending])] : this.endingsSeen,
      flags,
      lastSummary: this.ending ?? `call ${this.callNo}, ${this.clues.size} clues`,
      lastCallAt: Date.now(),
    };
  }

  // ---------- internals ----------

  private applyIntents(text: string, out: Line[]) {
    const has = (k: string) => INTENTS[k].test(text);
    const mentions = (n: string) => new RegExp(`\\b${n}\\b`, "i").test(text);

    this.committedThisTurn = has("offer_help") || has("promise_silence") || /(go now|just go|get her out|drive|do it)/i.test(text);
    if (has("offer_help")) { this.trust++; this.flags.add("offered_help"); out.push(...this.reveal("c3_route", "wren")); }
    if (has("promise_silence")) { this.trust++; this.flags.add("promised_silence"); }
    if (has("threaten_report") && !has("negated_threat")) {
      this.threats++;
      if (this.threats === 1 && !this.clues.has("c1_duchess")) {
        this.trust -= 1;
        out.push({ speaker: "gus", text: "Police? Over a tortoise? Simmer down, pal." });
        this.unlock("c1_duchess");
      } else if (this.threats === 1) {
        this.trust -= 1;
        out.push({ speaker: "wren", text: "Please don't. She's a hundred and four. Just listen first." });
      } else { this.trust -= 2; this.flags.add("threatened_report"); }
    }
    if (has("be_kind")) { this.trust++; if (this.clues.has("c1_duchess")) out.push(...this.reveal("c4_door", "wren")); }

    if (has("ask_who")) this.askWhoCount++;
    if (has("accuse_lie")) this.accuseCount++;
    if (has("probe") || this.askWhoCount >= 2 || this.accuseCount >= 2 || (has("accuse_lie") && this.askWhoCount >= 1)
      || (this.liesTold.size >= 1 && (has("ask_who") || has("accuse_lie")))) out.push(...this.reveal("c1_duchess"));

    if (has("ask_coming") || (has("ask_why") && this.clues.has("c1_duchess"))) out.push(...this.reveal("c2_crane", "gus"));
    if (has("ask_where")) out.push(...this.reveal("c3_route", "wren"));
    if (has("ask_found_out")) out.push(...this.reveal("c4_door", "wren"));

    if (has("ask_hiding") && !this.clues.has("c5_envelope")) {
      this.flags.add("envelope_hinted");
      out.push({ speaker: "wren", text: "He's been odd since Crane gave him an envelope. It had a C on it." });
    }
    if (has("ask_why") && /\b(how do you know|so sure|exact|six)\b/i.test(text)) {
      this.flags.add("gus_time_asked");
      if (!this.clues.has("c5_envelope")) out.push({ speaker: "gus", text: "Because he told me. Personally. Never mind why." });
    }
    if (has("mention_money")) {
      if (this.callNo >= 2 || this.flags.has("envelope_hinted")) out.push(...this.reveal("c5_envelope", "gus"));
      else out.push({ speaker: "gus", text: "Money? That's off the menu, pal." });
    }
    if (has("mention_tag") || has("ask_owner")) out.push(...this.reveal("c6_tag"));

    if (this.clues.has("c5_envelope") && !this.clues.has("c6_tag") && !text.includes("?") && /\bwren\b/i.test(text) && /\b(gus|he)\b.*\b(took|has|got)\b.*\b(money|envelope|paid)\b/i.test(text)) this.flags.add("exposed_gus");
    if (this.clues.has("c4_door") && /\bgus\b/i.test(text) && /\b(door|conservatory)\b/i.test(text)) this.flags.add("exposed_wren");
    if (has("suggest_truth")) this.flags.add("suggested_truth");
    this.trust = Math.max(-3, Math.min(3, this.trust));
  }

  private finishTurn(out: Line[], text: string, afterDiscovery: boolean): Turn {
    // Call 3 always resolves: Gus confesses at 120 s, endings forced at 150 s.
    const t = (Date.now() - this.startedAt) / 1000;
    if (this.callNo === 3 && t >= 120 && !this.forcedRevealDone && !this.clues.has("c5_envelope")) {
      this.forcedRevealDone = true;
      this.clues.add("c5_envelope"); this.clues.add("c4_door");
      out.push(...(S.callback.call_3.forced_reveal.lines as Line[]));
    }
    const end = this.checkEnding(this.callNo === 3 && t >= 150);
    if (end) return { scripted: [...out, ...end], end: true };

    if (INTENTS.goodbye.test(text) && !afterDiscovery) {
      out.push({ speaker: "gus", text: "Right. Mind how you go. And you never heard us." });
      return { scripted: out, end: true };
    }
    if (out.length) { this.cluelessTurns = 0; return this.turnFor(out); }
    if (afterDiscovery) return { scripted: out };
    if (!this.clues.has("c1_duchess") && this.liesTold.size >= 2 && ++this.cluelessTurns >= 2 && !this.hinted) {
      this.hinted = true;
      return { scripted: [{ speaker: "wren", text: "Okay, so, you heard 'she'. Ask me what she is. Go on." }] };
    }
    // Until "she" is known, each character tells their cover story once, as scripted
    // lines, so a well-timed interruption can break it.
    if (!this.clues.has("c1_duchess") && this.callNo === 1) {
      for (const id of [this.pickSpeaker(text), this.pickSpeaker(text) === "gus" ? "wren" : "gus"]) {
        if (this.liesTold.has(id)) continue;
        this.liesTold.add(id);
        this.nextSpeaker = id === "gus" ? "wren" : "gus";
        return { scripted: (S.characters as Character[]).find((c) => c.id === id)!.the_lie.lie_lines };
      }
    }
    return { generate: { speaker: this.pickSpeaker(text), messages: this.prompt(this.pickSpeaker(text), text) } };
  }

  private turnFor(lines: Line[]): Turn {
    const end = this.checkEnding(false);
    return end ? { scripted: [...lines, ...end], end: true } : { scripted: lines };
  }

  private committedThisTurn = false;

  private checkEnding(forced: boolean): Line[] | null {
    if (this.ending) return null;
    const c = (id: string) => this.clues.has(id);
    const f = (id: Flag) => this.flags.has(id);
    let id: string | null = null;
    if (c("c5_envelope") && c("c6_tag") && f("suggested_truth") && !f("threatened_report")) id = "e4_town_property";
    else if (f("exposed_gus") && !f("suggested_truth")) id = "e3_split";
    else if (c("c1_duchess") && c("c3_route") && (f("offered_help") || f("promised_silence")) && this.trust >= 1 && !f("threatened_report") && this.committedThisTurn && this.callerTurns.length >= 5) id = "e1_getaway";
    else if (f("threatened_report") || this.trust <= -2) id = "e2_abort";
    if (!id && forced) id = c("c6_tag") ? "e4_town_property" : this.trust >= 0 ? "e1_getaway" : "e2_abort";
    if (!id) return null;
    this.ending = id;
    this.phase = "resolution";
    return ((S.endings as Ending[]).find((e) => e.id === id)!.final_lines);
  }

  private reveal(id: string, prefer?: string): Line[] {
    if (this.clues.has(id)) return [];
    if (id === "c5_envelope" && this.callNo < 2 && !this.flags.has("envelope_hinted")) return [];
    this.unlock(id);
    const clue = (S.clues as Clue[]).find((c) => c.id === id)!;
    const lines = clue.reveal_lines;
    if (prefer) {
      const p = lines.filter((l) => l.speaker === prefer);
      if (p.length) return p;
    }
    return lines;
  }

  private unlock(id: string) { this.clues.add(id); }

  private discoveredLines(text: string): Line[] {
    const v = S.on_discovered.variants as { id: string; lines: Line[] }[];
    const want = INTENTS.offer_help.test(text) || INTENTS.promise_silence.test(text) ? "recruit"
      : this.lastLine && this.history.length < 4 ? "panic" : "suspicion";
    return (v.find((x) => x.id === want) ?? v[1]).lines;
  }

  private pickVariant(vs: Variant[]): Line[] {
    for (const v of vs) {
      const w = v.when.toLowerCase();
      if (w.startsWith("default")) return v.lines;
      if (w.includes("discovered is false") && !this.flags.has("spoke")) return v.lines;
      if (w.includes("threatened_report") && this.flags.has("threatened_report")) return v.lines;
      if ((w.includes("offered_help") || w.includes("promised_silence")) && (this.flags.has("offered_help") || this.flags.has("promised_silence"))) return v.lines;
      if (w.includes("clues include c5_envelope") && this.clues.has("c5_envelope")) return v.lines;
      if (w.includes("envelope_hinted") && this.flags.has("envelope_hinted")) return v.lines;
    }
    return vs[vs.length - 1].lines;
  }

  private pick(lines: Line[]): Line {
    return lines[this.deflectIdx++ % lines.length];
  }

  private pickSpeaker(text: string): string {
    if (/\bwren\b/i.test(text)) return "wren";
    if (/\bgus\b/i.test(text)) return "gus";
    return this.nextSpeaker;
  }

  private prompt(speaker: string, callerText: string): Msg[] {
    const ch = (S.characters as Character[]).find((c) => c.id === speaker)!;
    const other = speaker === "gus" ? "Wren" : "Gus";
    const known = (S.clues as Clue[]).filter((c) => this.clues.has(c.id)).map((c) => c.fact);
    const lieActive = !this.clues.has("c1_duchess");
    const sys = [
      `You are ${ch.short_name} (${ch.role}) on a crossed phone line at ${this.clockTime()} in a seaside hotel. ${ch.personality}`,
      `Speech habits: ${ch.speech_tics.slice(0, 3).join(" ")}`,
      `A stranger has overheard you and ${other} planning something. Talk to the stranger.`,
      lieActive ? `Keep up your cover story: ${ch.the_lie.statement} Do not reveal what "she" really is.` : `The stranger knows these facts: ${known.join(" ")}`,
      `Never reveal anything else you are hiding. Deflect questions about it in character.`,
      `Reply with ONE short spoken line, under 20 words, plain English, no stage directions, no quotes, no name prefix.`,
      `Only these names exist: Gus, Wren, Crane, the Saltmarsh Hotel. Never invent other people or places.`,
      `Refuse real crime methods, violence, or anything unsafe in character. Never say you are an AI.`,
    ].join("\n");
    const recent = this.history.slice(-8).map((l) => (l.speaker === "caller" ? `Stranger: ${l.text}` : `${l.speaker === "gus" ? "Gus" : "Wren"}: ${l.text}`)).join("\n");
    return [
      { role: "system", content: sys },
      { role: "user", content: `${recent}\n\nThe stranger just said: "${callerText}"\nReply as ${ch.short_name}:` },
    ];
  }

  private clockTime(): string {
    return this.callNo === 1 ? "3 a.m." : this.callNo === 2 ? "4:10 a.m." : "5:20 a.m.";
  }
}

interface Variant { when: string; lines: Line[] }
interface Clue { id: string; fact: string; reveal_lines: Line[] }
interface Ending { id: string; final_lines: Line[] }
interface Character {
  id: string; short_name: string; role: string; personality: string; speech_tics: string[];
  the_lie: { statement: string; lie_lines: Line[]; if_interrupted_mid_lie: Line[] };
  silence_fill: Line[];
}
