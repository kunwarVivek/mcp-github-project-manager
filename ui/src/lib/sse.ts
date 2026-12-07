export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

/**
 * Incremental Server-Sent Events parser (WHATWG rules): feed it text chunks of
 * any size, get back the messages completed so far. A line terminator split
 * across two chunks (`\r` then `\n`) is handled.
 */
export function createSseParser(): { push(chunk: string): SseMessage[] } {
  let buffer = "";
  let event = "";
  let id: string | undefined;
  let data: string[] = [];

  const dispatch = (out: SseMessage[]): void => {
    if (data.length > 0) {
      out.push({ event: event === "" ? "message" : event, data: data.join("\n"), id });
    }
    event = "";
    data = [];
  };

  const handleLine = (line: string, out: SseMessage[]): void => {
    if (line === "") {
      dispatch(out);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
  };

  return {
    push(chunk: string): SseMessage[] {
      const out: SseMessage[] = [];
      buffer += chunk;
      for (;;) {
        const end = buffer.search(/[\r\n]/);
        if (end === -1) break;
        if (buffer[end] === "\r" && end === buffer.length - 1) break; // maybe half of \r\n
        const terminator = buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1;
        handleLine(buffer.slice(0, end), out);
        buffer = buffer.slice(end + terminator);
      }
      return out;
    },
  };
}

/** Yields the messages of an SSE response body until the stream ends. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield* parser.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}
