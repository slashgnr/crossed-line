// Crossed Line: a Twilio ConversationRelay voice game on Cloudflare Workers.
//
// Flow: Twilio number -> POST /voice (TwiML) -> <ConversationRelay url="wss://.../ws">
// -> one CallSession Durable Object per call. Caller memory lives in a CallerMemory
// Durable Object keyed by a hash of the caller number. A Budget Durable Object caps
// total minutes per day so a public number cannot run up costs.

import { CallSession } from "./session.ts";
import { CallerMemory } from "./memory.ts";
import { Budget } from "./budget.ts";
import { VOICES } from "./voices.ts";
import { streamChat } from "./llm.ts";
import { ops } from "./ops.ts";

export { CallSession, CallerMemory, Budget };

export interface Env {
  AI: Ai;
  CALL: DurableObjectNamespace;
  CALLER: DurableObjectNamespace;
  BUDGET: DurableObjectNamespace;
  WS_SECRET: string; // our own random secret for signing WebSocket URLs (not a Twilio credential)
  MAX_CALL_SECONDS: string;
  DAILY_MINUTES: string;
  LLM_MODEL: string;
  LLM_FALLBACK_MODEL: string;
  // Optional, operator demo only: the hashed demo caller number and a Twilio API key
  // used to record that one caller's calls. Unset in public use: nothing is recorded.
  DEMO_CALLER_HASH?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_API_KEY_SID?: string;
  TWILIO_API_KEY_SECRET?: string;
  OPS_SECRET?: string;   // operator test endpoints (/ops/*)
  DEMO_NUMBER?: string;  // the game's own number, used as the scripted test caller
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/voice" && req.method === "POST") return voice(req, env, url);
    if (url.pathname === "/voice-done" && req.method === "POST") return twiml("<Hangup/>");
    if (url.pathname === "/ws") return websocket(req, env, url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname.startsWith("/ops/")) return ops(req, env, url);
    if (url.pathname === "/test-llm" && req.method === "POST" && req.headers.get("x-test") === env.WS_SECRET) return testLlm(req, env);
    return new Response("Crossed Line. Call the number to listen in.", { status: 200 });
  },
};

async function voice(req: Request, env: Env, url: URL): Promise<Response> {
  const form = await req.formData();
  const callSid = String(form.get("CallSid") ?? "");
  if (!callSid) return twiml("<Hangup/>");

  const budget = env.BUDGET.get(env.BUDGET.idFromName("global"));
  const ok = await (await budget.fetch("https://budget/check", { method: "POST" })).json<{ ok: boolean }>();
  if (!ok.ok) {
    return twiml(
      `<Say voice="Google.en-US-Chirp3-HD-Aoede">The line is closed for tonight. Try again tomorrow.</Say><Hangup/>`,
    );
  }

  const exp = Math.floor(Date.now() / 1000) + 120;
  const token = await sign(env.WS_SECRET, `${callSid}.${exp}`);
  const wss = `wss://${url.host}/ws?sid=${encodeURIComponent(callSid)}&exp=${exp}&t=${token}`;
  const first = VOICES.default;

  return twiml(
    `<Connect action="https://${url.host}/voice-done">` +
      `<ConversationRelay url="${xml(wss)}" ttsProvider="ElevenLabs" voice="${first}" ` +
      `interruptible="any" welcomeGreetingInterruptible="any" preemptible="false" ` +
      `ignoreBackchannel="true" dtmfDetection="true" reportInputDuringAgentSpeech="none" partialPrompts="true" ` +
      `hints="Gus,Wren,Duchess,Crane,Marigold,Saltmarsh,Pellow Point,tortoise,courier,crossed line" />` +
      `</Connect>`,
  );
}

async function websocket(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
  const sid = url.searchParams.get("sid") ?? "";
  const exp = Number(url.searchParams.get("exp") ?? 0);
  const t = url.searchParams.get("t") ?? "";
  if (!sid || exp < Date.now() / 1000 || t !== (await sign(env.WS_SECRET, `${sid}.${exp}`))) {
    return new Response("forbidden", { status: 403 });
  }
  const stub = env.CALL.get(env.CALL.idFromName(sid));
  return stub.fetch(req);
}

function twiml(body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, {
    headers: { "Content-Type": "text/xml" },
  });
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export async function sign(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashCaller(from: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`crossed-line:${from}`));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Operator-only latency probe: runs one model turn and reports time to first token.
async function testLlm(req: Request, env: Env): Promise<Response> {
  const { messages, model } = await req.json<{ messages: import("./llm.ts").Msg[]; model?: string }>();
  const e = model ? { ...env, LLM_MODEL: model } : env;
  const t0 = Date.now();
  let first = 0;
  let text = "";
  for await (const p of streamChat(e as Env, messages)) { if (!first) first = Date.now() - t0; text += p; }
  return Response.json({ ttft_ms: first, total_ms: Date.now() - t0, text });
}
