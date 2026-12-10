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

  // POST /ops/reset: forget the test callers (the demo number and the browser caller).
  if (url.pathname === "/ops/reset" && req.method === "POST") {
    for (const who of [env.DEMO_NUMBER, `client:${BROWSER_CALLER}`]) {
      const mem = env.CALLER.get(env.CALLER.idFromName(await hashCaller(who)));
      await mem.fetch("https://mem/", { method: "PUT", body: JSON.stringify(EMPTY) });
    }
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

  // GET /ops/token: a 1-hour Voice access token for the browser test caller. Creates the
  // TwiML App (browser calls -> /voice) on first use.
  if (url.pathname === "/ops/token") {
    const appSid = await ensureApp(api, auth, `https://${url.host}/voice`);
    const now = Math.floor(Date.now() / 1000);
    const token = await jwt(env.TWILIO_API_KEY_SECRET, {
      jti: `${env.TWILIO_API_KEY_SID}-${now}`, iss: env.TWILIO_API_KEY_SID, sub: env.TWILIO_ACCOUNT_SID, iat: now, exp: now + 3600,
      grants: { identity: BROWSER_CALLER, voice: { incoming: { allow: false }, outgoing: { application_sid: appSid } } },
    });
    return Response.json({ token, identity: BROWSER_CALLER, appSid });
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

export const BROWSER_CALLER = "demo-caller";

async function ensureApp(api: string, auth: string, voiceUrl: string): Promise<string> {
  const name = "crossed-line-browser-caller";
  const list = await (await fetch(`${api}/Applications.json?FriendlyName=${name}`, { headers: { authorization: auth } })).json<{ applications?: { sid: string; voice_url: string }[] }>();
  const found = list.applications?.[0];
  if (found && found.voice_url === voiceUrl) return found.sid;
  const body = new URLSearchParams({ FriendlyName: name, VoiceUrl: voiceUrl, VoiceMethod: "POST" });
  const target = found ? `${api}/Applications/${found.sid}.json` : `${api}/Applications.json`;
  const r = await (await fetch(target, { method: "POST", headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" }, body })).json<{ sid: string }>();
  return r.sid;
}

async function jwt(secret: string, payload: Record<string, unknown>): Promise<string> {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const head = b64({ alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" });
  const data = `${head}.${b64(payload)}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return `${data}.${btoa(String.fromCharCode(...sig)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
}

function esc(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
}
