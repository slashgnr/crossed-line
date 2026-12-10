// Operator-only test tools, gated by the OPS_SECRET header. Used to play scripted test
// calls into the live number (Twilio calls its own number; the calling leg speaks the
// caller's lines with a TTS voice) and to fetch the resulting recordings.
import type { Env } from "./index.ts";
import { hashCaller } from "./index.ts";
import { EMPTY } from "./memory.ts";

interface Step { pause?: number; say?: string }

export async function ops(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.OPS_SECRET || req.headers.get("x-ops") !== env.OPS_SECRET) return new Response("not found", { status: 404 });
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_API_KEY_SID || !env.TWILIO_API_KEY_SECRET || !env.DEMO_NUMBER) {
    const missing = (["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "DEMO_NUMBER"] as const).filter((k) => !env[k]);
    return new Response(`ops not configured: missing ${missing.join(", ")}`, { status: 503 });
  }
  const api = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}`;
  const auth = "Basic " + btoa(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`);

  // POST /ops/reset: forget the test caller (the number calling itself).
  if (url.pathname === "/ops/reset" && req.method === "POST") {
    const key = await hashCaller(env.DEMO_NUMBER);
    const mem = env.CALLER.get(env.CALLER.idFromName(key));
    await mem.fetch("https://mem/", { method: "PUT", body: JSON.stringify(EMPTY) });
    return Response.json({ ok: true });
  }

  // POST /ops/call {steps:[{pause,say}], voice?}: place a scripted test call.
  if (url.pathname === "/ops/call" && req.method === "POST") {
    const { steps, voice = "Polly.Matthew-Neural" } = await req.json<{ steps: Step[]; voice?: string }>();
    let tw = "<Response>";
    for (const s of steps.slice(0, 40)) {
      if (s.pause) tw += `<Pause length="${Math.min(60, Math.max(1, Math.round(s.pause)))}"/>`;
      if (s.say) tw += `<Say voice="${esc(voice)}">${esc(s.say.slice(0, 300))}</Say>`;
    }
    tw += "<Hangup/></Response>";
    const body = new URLSearchParams({ To: env.DEMO_NUMBER, From: env.DEMO_NUMBER, Twiml: tw, TimeLimit: "240" });
    const r = await fetch(`${api}/Calls.json`, { method: "POST", headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" }, body });
    const j = await r.json<{ sid?: string; status?: string; message?: string }>();
    return Response.json({ status: r.status, sid: j.sid, callStatus: j.status, message: j.message });
  }

  // GET /ops/recordings: the 20 most recent recordings.
  if (url.pathname === "/ops/recordings") {
    const r = await fetch(`${api}/Recordings.json?PageSize=20`, { headers: { authorization: auth } });
    const j = await r.json<{ recordings?: { sid: string; call_sid: string; duration: string; channels: number; date_created: string; status: string }[] }>();
    return Response.json((j.recordings ?? []).map((x) => ({ sid: x.sid, call: x.call_sid, seconds: x.duration, channels: x.channels, at: x.date_created, status: x.status })));
  }

  // GET /ops/media?sid=RE...: the recording audio (dual-channel WAV).
  if (url.pathname === "/ops/media") {
    const sid = url.searchParams.get("sid") ?? "";
    if (!/^RE[0-9a-f]{32}$/.test(sid)) return new Response("bad sid", { status: 400 });
    const r = await fetch(`${api}/Recordings/${sid}.wav?RequestedChannels=2`, { headers: { authorization: auth } });
    return new Response(r.body, { status: r.status, headers: { "content-type": "audio/wav" } });
  }

  return new Response("not found", { status: 404 });
}

function esc(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
}
