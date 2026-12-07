// Global daily cap on call minutes. Each call reserves its maximum length up front
// and returns the unused part when it ends, so concurrent calls cannot overshoot.
import type { Env } from "./index.ts";

export class Budget {
  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const day = new Date().toISOString().slice(0, 10);
    const key = `used:${day}`;
    const used = ((await this.state.storage.get<number>(key)) ?? 0);
    const cap = Number(this.env.DAILY_MINUTES) * 60;
    const max = Number(this.env.MAX_CALL_SECONDS);

    if (url.pathname === "/check") {
      if (used + max > cap) return Response.json({ ok: false, used, cap });
      await this.state.storage.put(key, used + max);
      return Response.json({ ok: true, used: used + max, cap });
    }
    if (url.pathname === "/refund") {
      const { seconds } = await req.json<{ seconds: number }>();
      const refund = Math.max(0, Math.min(max, max - Math.ceil(seconds)));
      await this.state.storage.put(key, Math.max(0, used - refund));
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }
}
