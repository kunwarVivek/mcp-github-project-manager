import { describe, expect, it } from "vitest";
import { createSseParser, readSse } from "../../../../ui/src/lib/sse";

describe("SSE parser", () => {
  it("reassembles events split at arbitrary chunk boundaries, including CRLF", () => {
    const parser = createSseParser();
    const wire = 'event: x\r\ndata: {"a":1}\r\n\r\n: keepalive\n\ndata: l1\ndata: l2\n\n';
    const out = [];
    for (const ch of wire) out.push(...parser.push(ch));
    expect(out).toEqual([
      { event: "x", data: '{"a":1}', id: undefined },
      { event: "message", data: "l1\nl2", id: undefined },
    ]);
  });

  it("does not emit an event until its blank line arrives", () => {
    const parser = createSseParser();
    expect(parser.push('data: {"type":"STATE_DELTA"}\n')).toEqual([]);
    expect(parser.push("\n")).toHaveLength(1);
  });

  it("reads messages from a response body stream", async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("data: one\n\ndata: t"));
        c.enqueue(enc.encode("wo\n\n"));
        c.close();
      },
    });
    const got: string[] = [];
    for await (const m of readSse(body)) got.push(m.data);
    expect(got).toEqual(["one", "two"]);
  });
});
