// Per-caller memory, keyed by a hash of the caller's number (raw numbers are never stored).
import type { Env } from "./index.ts";

export interface CallerState {
  calls: number;
  clues: string[];
  endings: string[];
  flags: Record<string, string | number | boolean>;
  lastSummary: string;
  lastCallAt: number;
}

export const EMPTY: CallerState = { calls: 0, clues: [], endings: [], flags: {}, lastSummary: "", lastCallAt: 0 };

export class CallerMemory {
  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(req: Request): Promise<Response> {
    if (req.method === "GET") {
      return Response.json((await this.state.storage.get<CallerState>("s")) ?? EMPTY);
    }
    if (req.method === "PUT") {
      const s = await req.json<CallerState>();
      await this.state.storage.put("s", s);
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }
}
