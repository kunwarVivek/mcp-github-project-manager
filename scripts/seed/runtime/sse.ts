import { isRecord, type Json } from "./client";
import { sleep } from "./util";

/** One server-sent-events frame: its `event:` name and its parsed `data:` JSON (when it is JSON). */
export interface SseFrame {
  event: string;
  data: unknown;
}

/**
 * A live SSE connection read in the background. `waitFor` resolves with the first
 * frame (already received or still to come) that satisfies the predicate.
 */
export class SseReader {
  readonly frames: SseFrame[] = [];
  private readonly controller = new AbortController();
  private done: Promise<void> | undefined;

  /** Opens the stream; resolves once the response headers arrived. */
  static async open(url: string, init: RequestInit = {}): Promise<SseReader> {
    const reader = new SseReader();
    const res = await fetch(url, { ...init, signal: reader.controller.signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE ${url} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    reader.done = reader.pump(res.body);
    return reader;
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseFrame(raw);
          if (frame) this.frames.push(frame);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // aborted by close(), or the server went away: the frames received so far stay readable.
    }
  }

  async waitFor(
    what: string,
    predicate: (frame: SseFrame) => boolean,
    timeoutMs = 30_000
  ): Promise<SseFrame> {
    const deadline = Date.now() + timeoutMs;
    let seen = 0;
    for (;;) {
      for (; seen < this.frames.length; seen++) {
        const frame = this.frames[seen];
        if (frame && predicate(frame)) return frame;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `${what}: no matching SSE frame within ${timeoutMs} ms; received ${JSON.stringify(
            this.frames.map((f) =>
              isRecord(f.data) && typeof f.data.type === "string" ? f.data.type : f.event
            )
          ).slice(0, 400)}`
        );
      }
      await sleep(250);
    }
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.done;
  }
}

function parseFrame(raw: string): SseFrame | undefined {
  let event = "message";
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return undefined;
  const text = data.join("\n");
  try {
    return { event, data: JSON.parse(text) as unknown };
  } catch {
    return { event, data: text };
  }
}

export function asJson(value: unknown): Json {
  return isRecord(value) ? value : {};
}
