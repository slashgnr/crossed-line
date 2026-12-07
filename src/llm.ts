// Streaming chat completion on Workers AI with a fallback model and a hard timeout.
import type { Env } from "./index.ts";

export interface Msg { role: "system" | "user" | "assistant"; content: string }

export async function* streamChat(env: Env, messages: Msg[], maxTokens = 120, timeoutMs = 2500): AsyncGenerator<string> {
  for (const model of [env.LLM_MODEL, env.LLM_FALLBACK_MODEL]) {
    try {
      const stream = (await withTimeout(
        env.AI.run(model as any, { messages, stream: true, max_tokens: maxTokens, temperature: 0.7 }) as Promise<ReadableStream>,
        timeoutMs,
      )) as ReadableStream<Uint8Array>;
      let any = false;
      for await (const piece of sseText(stream)) { any = true; yield piece; }
      if (any) return;
    } catch (e) {
      console.log("llm error", model, String(e));
    }
  }
  throw new Error("all models failed");
}

async function* sseText(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const j = JSON.parse(data);
        const t = j.response ?? j.choices?.[0]?.delta?.content ?? "";
        if (t) yield t;
      } catch { /* partial line */ }
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}
