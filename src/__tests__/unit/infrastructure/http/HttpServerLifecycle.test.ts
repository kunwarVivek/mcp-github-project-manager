import { createHmac, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import { createServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Role, SendMessageRequest } from "@a2a-js/sdk";
import nock from "nock";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAgentCard } from "../../../../infrastructure/a2a/agent-card";
import { PoolRequestHandler } from "../../../../infrastructure/a2a/PoolRequestHandler";
import { EventStore } from "../../../../infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import { RejectAllAuthenticator } from "../../../../infrastructure/http/auth/createInboundAuthenticator";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../../../../infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";
import { A2ATaskPool } from "../../../../services/a2a/A2ATaskPool";
import { FakePoolGitHub } from "../../../helpers/FakePoolGitHub";

// A small limit so a few loopback requests trip the limiter.
vi.mock("../../../../env", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../../../../env");
  return { ...actual, HTTP_RATE_LIMIT: 5, HTTP_RATE_WINDOW_MS: 60000 };
});

const SECRET = "whsec-lifecycle";
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const sign = (body: Buffer) => `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;

class BearerAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    return header === "Bearer good"
      ? { ok: true, method: "shared-bearer", subject: "agent-7" }
      : { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("HttpServer lifecycle and webhook ingestion", () => {
  let dir: string;
  const servers: HttpServer[] = [];

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "http-life-"));
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function start(
    extra: ConstructorParameters<typeof HttpServer>[3] = {},
    auth: InboundAuthenticator = new RejectAllAuthenticator()
  ): Promise<{ base: string; server: HttpServer }> {
    const port = await freePort();
    const server = new HttpServer(
      new GitHubWebhookHandler(SECRET, false, logger),
      new EventSubscriptionManager(logger),
      new EventStore({ storageDirectory: dir }, logger),
      {
        port,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        ...extra,
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      auth
    );
    await server.start();
    servers.push(server);
    return { base: `http://127.0.0.1:${extra.port ?? port}`, server };
  }

  /** Posts a signed ping, writing `body` in the given pieces with a pause between them. */
  function postWebhook(
    base: string,
    body: Buffer,
    pieces: Buffer[] = [body],
    extraHeaders: Record<string, string> = {}
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        `${base}/webhooks/github`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": body.length,
            "X-GitHub-Event": "ping",
            "X-GitHub-Delivery": randomUUID(),
            "X-Hub-Signature-256": sign(body),
            ...extraHeaders,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.on("error", reject);
      void (async () => {
        for (const piece of pieces) {
          req.write(piece);
          // A real socket pause: it is what makes the server see the pieces as separate chunks.
          await new Promise((r) => setTimeout(r, 25));
        }
        req.end();
      })();
    });
  }

  it("verifies the signature of a multibyte payload split across chunks", async () => {
    const { base } = await start();
    const body = Buffer.from(
      JSON.stringify({
        zen: "ship it 🚀 café 日本語",
        hook_id: 1,
        repository: { full_name: "a/b" },
      })
    );
    // Cut inside the 4-byte rocket so each half alone is invalid UTF-8.
    const cut = body.indexOf(Buffer.from("🚀")) + 2;

    const status = await postWebhook(base, body, [body.subarray(0, cut), body.subarray(cut)]);

    expect(status).toBe(200);
  });

  it("still rejects a body whose signature does not match its bytes", async () => {
    const { base } = await start();
    const body = Buffer.from(
      JSON.stringify({ zen: "x", hook_id: 1, repository: { full_name: "a/b" } })
    );
    const tampered = Buffer.from(body.toString().replace('"x"', '"y"'));

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${base}/webhooks/github`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-GitHub-Event": "ping",
            "X-Hub-Signature-256": sign(body),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.on("error", reject);
      req.end(tampered);
    });

    expect(status).toBe(401);
  });

  it("accepts a 150-delivery burst from one address while other routes stay limited", async () => {
    const { base } = await start();
    const body = Buffer.from(
      JSON.stringify({ zen: "burst", hook_id: 1, repository: { full_name: "a/b" } })
    );

    const statuses: number[] = [];
    for (let i = 0; i < 150; i++) statuses.push(await postWebhook(base, body));

    expect(statuses.filter((s) => s !== 200)).toEqual([]);
    const health: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await fetch(`${base}/health`);
      await res.arrayBuffer();
      health.push(res.status);
    }
    expect(health.slice(-2)).toEqual([429, 429]);
  }, 30_000);

  it("rejects a bad-signature flood with 429 once the failure budget is spent, without affecting other addresses", async () => {
    // The peer is a trusted proxy, so X-Forwarded-For names the client.
    const { base } = await start({ trustedProxies: ["127.0.0.1"] });
    const body = Buffer.from(
      JSON.stringify({ zen: "flood", hook_id: 1, repository: { full_name: "a/b" } })
    );
    const from = (ip: string, bad = false) =>
      postWebhook(base, body, [body], {
        "X-Forwarded-For": ip,
        ...(bad ? { "X-Hub-Signature-256": "sha256=deadbeef" } : {}),
      });

    const flood: number[] = [];
    for (let i = 0; i < 8; i++) flood.push(await from("203.0.113.9", true));

    // HTTP_RATE_LIMIT is 5: five failures are answered 401, then the address is refused up front.
    expect(flood).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    expect(await from("203.0.113.9")).toBe(429);
    expect(await from("198.51.100.7")).toBe(200);
  });

  it("never throttles GitHub's address for 200 signed deliveries it cannot use, while bad signatures still do", async () => {
    const { base } = await start({ trustedProxies: ["127.0.0.1"] });
    const body = Buffer.from(JSON.stringify({ repository: { full_name: "a/b" } }));
    const from = (bad = false) =>
      postWebhook(base, body, [body], {
        "X-Forwarded-For": "203.0.113.50",
        "X-GitHub-Event": "projects_v2",
        ...(bad ? { "X-Hub-Signature-256": "sha256=deadbeef" } : {}),
      });

    const statuses: number[] = [];
    for (let i = 0; i < 200; i++) statuses.push(await from());
    expect(statuses.filter((s) => s !== 200)).toEqual([]);

    const flood: number[] = [];
    for (let i = 0; i < 7; i++) flood.push(await from(true));
    expect(flood).toEqual([401, 401, 401, 401, 401, 429, 429]);
  }, 30_000);

  it("shuts down within the grace period while an A2A stream is open", async () => {
    const github = new FakePoolGitHub();
    const port = await freePort();
    const agentCard = buildAgentCard({ baseUrl: `http://127.0.0.1:${port}`, version: "9.9.9" });
    const requestHandler = new PoolRequestHandler(
      new A2ATaskPool(github.factory, { projectId: github.projectId, label: "a2a" }, logger),
      agentCard,
      {
        streamPollMs: 600_000,
        actionPolicy: () => ({ readOnly: false, deny: [] }),
        audit: { trackMutation: async (_meta, fn) => fn() },
      }
    );
    const { base, server } = await start(
      { port, a2a: { requestHandler, agentCard }, shutdownGraceMs: 500 },
      new BearerAuthenticator()
    );
    const message: SendMessageRequest = {
      tenant: "",
      message: {
        messageId: randomUUID(),
        contextId: "",
        taskId: "",
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: "text", value: "stay open" },
            metadata: undefined,
            filename: "",
            mediaType: "text/plain",
          },
        ],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: undefined,
    };
    const res = await fetch(`${base}/a2a`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "A2A-Version": "1.0",
        Authorization: "Bearer good",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "SendStreamingMessage",
        params: SendMessageRequest.toJSON(message),
      }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read(); // the task event: the stream is now idle and open
    expect(server.getStatus().connections).toBe(1);

    const started = Date.now();
    await server.stop();

    expect(Date.now() - started).toBeLessThan(2000);
    expect(server.getStatus().running).toBe(false);
    // The client sees the stream end (or the socket drop) rather than hang.
    await expect(
      reader.read().then(
        (r) => r.done,
        () => true
      )
    ).resolves.toBe(true);
  }, 15_000);
});
