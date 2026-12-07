// Text playtest of the engine without Twilio or an LLM.
// Usage: node --experimental-strip-types sim/sim.ts script.txt [state.json]
// Script lines: "say: text", "interrupt", "silence", "hangup". Free LLM turns print as [LLM gus].
import { Game, type Turn } from "../src/engine.ts";
import { EMPTY, type CallerState } from "../src/memory.ts";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const [script, statePath = "sim/state.json"] = process.argv.slice(2);
let prior: CallerState = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : EMPTY;
const g = new Game(prior);
let ended = false;
const show = (t: Turn | null) => {
  if (!t) return console.log("   (no response)");
  for (const l of t.scripted ?? []) { console.log(`   ${l.speaker.toUpperCase()}: ${l.text}`); g.onSpoken(l); }
  if (t.generate) { console.log(`   [LLM ${t.generate.speaker}]`); g.onGenerated(t.generate.speaker, "(free line)"); }
  if (t.end) { console.log("   == END =="); ended = true; }
};
console.log("--- call opens ---");
const open = g.opening();
const lines = open.scripted ?? [];
const steps = readFileSync(script, "utf8").split(/\r?\n/).filter((s) => s.trim() && !s.startsWith("#"));
// opening plays until the first "interrupt" or "say" step cuts it
let i = 0;
for (const l of lines) {
  if (steps[0]?.startsWith("interrupt@") && Number(steps[0].split("@")[1]) === i) {
    console.log(`   ${l.speaker.toUpperCase()}: ${l.text.slice(0, 15)}-- (cut)`); g.onSpoken(l); g.onInterrupt(l.text.slice(0, 15)); steps.shift(); break;
  }
  console.log(`   ${l.speaker.toUpperCase()}: ${l.text}`); g.onSpoken(l); i++;
}
for (const s of steps) {
  if (ended) break;
  if (s === "silence") { console.log("> (silence)"); show(g.onSilence()); continue; }
  if (s.startsWith("interrupt")) { console.log("> (interrupts)"); g.onInterrupt("Night cleaning"); continue; }
  if (s === "hangup") { console.log("> (hangs up)"); break; }
  const text = s.replace(/^say:\s*/, "");
  console.log(`> ${text}`);
  show(g.onPrompt(text));
}
writeFileSync(statePath, JSON.stringify(g.save(ended ? "ending" : "closed"), null, 1));
console.log("--- saved:", readFileSync(statePath, "utf8").replace(/\s+/g, " "));
