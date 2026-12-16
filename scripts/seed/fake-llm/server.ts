import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { answerFor, type ModelAnswer, type ModelRequest } from "./kinds";
import type { JsonSchema } from "./schema";

/**
 * An OpenAI-compatible stub for the AI tier of the seed (`SEED_AI=fake`), so
 * the AI journeys run in CI and Docker without a key, a quota or a network.
 *
 * It speaks what the product's `openai-compatible` provider sends:
 *   POST /v1/responses   structured (`text.format.json_schema`) and plain text
 *   POST /v1/embeddings  hashed bag-of-words vectors: similar texts are close
 * and what the seed asks of it:
 *   GET  /__stats        calls and tokens per kind (and in total)
 *   GET  /__requests?since=<n>  the prompts it received after the first n
 *   POST /__reset        forget both
 *
 * Token counts are `ceil(chars / 4)` of what was sent and returned, so a
 * product that meters usage can be checked against exactly what the "provider"
 * billed.
 */

export interface RecordedRequest {
  index: number;
  kind: string;
  route: "responses" | "embeddings";
  system: string;
  user: string;
  /** An answer that did not match the schema the product sent (a defect of this stub). */
  invalid?: string;
}

export interface FakeLlmStats {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  embeddingCalls: number;
  embeddingTokens: number;
  byKind: Record<string, number>;
  /** Answers that did not match the schema the product sent. Must stay 0. */
  invalidAnswers: number;
}

const EMBEDDING_DIMENSIONS = 128;
const STOPWORDS = new Set(
  "a an and are as at be by for from has have in is it its of on or that the this to was were will with when not".split(
    " "
  )
);

const tokensOf = (text: string): number => Math.ceil(text.length / 4);

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Unigrams and bigrams hashed into a unit vector: texts that share wording share direction. */
export function embed(text: string): number[] {
  const terms = (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOPWORDS.has(w));
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const add = (term: string, weight: number) => {
    const h = hash(term);
    vector[h % EMBEDDING_DIMENSIONS] += (h & 0x100) === 0 ? weight : -weight;
  };
  terms.forEach((term, i) => {
    add(term, 1);
    const next = terms[i + 1];
    if (next !== undefined) add(`${term} ${next}`, 1);
  });
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""
    )
    .join("");
}

/** The system and user text of a Responses API request body. */
function parseResponsesBody(body: Record<string, unknown>): ModelRequest {
  const system: string[] = [];
  const user: string[] = [];
  if (typeof body.instructions === "string") system.push(body.instructions);
  const input = Array.isArray(body.input) ? body.input : [];
  for (const message of input) {
    if (typeof message !== "object" || message === null) continue;
    const { role, content } = message as { role?: string; content?: unknown };
    (role === "system" || role === "developer" ? system : user).push(textOf(content));
  }
  const text = body.text as { format?: { type?: string; schema?: JsonSchema } } | undefined;
  const schema = text?.format?.type === "json_schema" ? text.format.schema : undefined;
  return { system: system.join("\n"), user: user.join("\n"), ...(schema ? { schema } : {}) };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export class FakeLlm {
  private readonly server: Server;
  private requests: RecordedRequest[] = [];
  private total: FakeLlmStats = emptyStats();
  private seq = 0;

  private constructor(server: Server) {
    this.server = server;
  }

  static async start(options: { port?: number; host?: string } = {}): Promise<FakeLlm> {
    const server = createServer();
    const fake = new FakeLlm(server);
    server.on("request", (req, res) => {
      fake.handle(req, res).catch((error: unknown) => {
        send(res, 500, {
          error: {
            message: error instanceof Error ? error.message : String(error),
            type: "fake_llm_error",
            code: "fake_llm_error",
          },
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => resolve());
    });
    // The stub never keeps a finished run alive.
    server.unref();
    return fake;
  }

  /** Base URL of the `/v1` API, as `AI_*_BASE_URL` takes it. */
  get baseUrl(): string {
    return `${this.origin}/v1`;
  }

  get origin(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  get stats(): FakeLlmStats {
    return { ...this.total, byKind: { ...this.total.byKind } };
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private record(entry: Omit<RecordedRequest, "index">): RecordedRequest {
    const full = { ...entry, index: this.seq++ };
    this.requests.push(full);
    return full;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://stub");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/__stats") return send(res, 200, this.stats);
    if (method === "GET" && url.pathname === "/__requests") {
      const since = Number(url.searchParams.get("since") ?? 0);
      return send(res, 200, {
        next: this.seq,
        requests: this.requests.filter((r) => r.index >= since),
      });
    }
    if (method === "POST" && url.pathname === "/__reset") {
      this.requests = [];
      this.total = emptyStats();
      return send(res, 200, { ok: true });
    }
    if (method === "GET" && url.pathname === "/v1/models") {
      return send(res, 200, { object: "list", data: [{ id: "fake-llm", object: "model" }] });
    }
    if (method === "POST" && url.pathname === "/v1/responses") {
      return this.responses(res, JSON.parse(await readBody(req)) as Record<string, unknown>);
    }
    if (method === "POST" && url.pathname === "/v1/embeddings") {
      return this.embeddings(res, JSON.parse(await readBody(req)) as Record<string, unknown>);
    }
    send(res, 404, {
      error: {
        message: `fake-llm: no route ${method} ${url.pathname}`,
        type: "not_found",
        code: "not_found",
      },
    });
  }

  private responses(res: ServerResponse, body: Record<string, unknown>): void {
    const request = parseResponsesBody(body);
    const answer: ModelAnswer = answerFor(request);
    const text = answer.value === undefined ? (answer.text ?? "") : JSON.stringify(answer.value);

    let invalid: string | undefined;
    if (request.schema && answer.value !== undefined) {
      const parsed = z.fromJSONSchema(request.schema).safeParse(answer.value);
      if (!parsed.success) invalid = parsed.error.message.slice(0, 500);
    }
    const input = tokensOf(request.system + request.user);
    const output = tokensOf(text);
    this.total.calls += 1;
    this.total.inputTokens += input;
    this.total.outputTokens += output;
    this.total.byKind[answer.kind] = (this.total.byKind[answer.kind] ?? 0) + 1;
    if (invalid) this.total.invalidAnswers += 1;
    this.record({
      kind: answer.kind,
      route: "responses",
      system: request.system,
      user: request.user,
      ...(invalid ? { invalid } : {}),
    });

    send(res, 200, {
      id: `resp_fake_${this.seq}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: typeof body.model === "string" ? body.model : "fake-llm",
      output: [
        {
          type: "message",
          id: `msg_fake_${this.seq}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: {
        input_tokens: input,
        output_tokens: output,
        total_tokens: input + output,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    });
  }

  private embeddings(res: ServerResponse, body: Record<string, unknown>): void {
    const inputs = (Array.isArray(body.input) ? body.input : [body.input]).map(String);
    const tokens = inputs.reduce((sum, text) => sum + tokensOf(text), 0);
    this.total.embeddingCalls += 1;
    this.total.embeddingTokens += tokens;
    this.total.byKind.embedding = (this.total.byKind.embedding ?? 0) + 1;
    this.record({
      kind: "embedding",
      route: "embeddings",
      system: "",
      user: inputs.join("\n---\n"),
    });
    send(res, 200, {
      object: "list",
      model: typeof body.model === "string" ? body.model : "fake-embedding",
      data: inputs.map((text, index) => ({ object: "embedding", index, embedding: embed(text) })),
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    });
  }
}

function emptyStats(): FakeLlmStats {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    embeddingCalls: 0,
    embeddingTokens: 0,
    byKind: {},
    invalidAnswers: 0,
  };
}
