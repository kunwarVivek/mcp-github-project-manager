import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  AgentCard,
  type Message,
  Role,
  type SendMessageRequest,
  type StreamResponse,
  type Task,
  TaskState,
} from "@a2a-js/sdk";
import {
  type Client,
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from "@a2a-js/sdk/client";
import nock from "nock";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TaskCheckedOutEvent, TaskCompletedEvent } from "../../../../domain/events";
import { domainEventBus } from "../../../../domain/events/DomainEventBus";
import type { ActionPolicy } from "../../../../domain/policy";
import { buildAgentCard } from "../../../../infrastructure/a2a/agent-card";
import { a2aBaseUrl, createA2aConfig } from "../../../../infrastructure/a2a/create-a2a-config";
import {
  PoolRequestHandler,
  type PoolRequestHandlerOptions,
} from "../../../../infrastructure/a2a/PoolRequestHandler";
import type { EventStore } from "../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../../../../infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import type { ILogger } from "../../../../infrastructure/logger/index";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";
import { A2ATaskPool } from "../../../../services/a2a/A2ATaskPool";
import { FakePoolGitHub } from "../../../helpers/FakePoolGitHub";

const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const BEARER = { Authorization: "Bearer good" };

class StubAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer good") return { ok: true, method: "shared-bearer", subject: "agent-7" };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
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

const authedFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), ...BEARER } });

function message(text: string, extra: Partial<Message> = {}): SendMessageRequest {
  return {
    tenant: "",
    message: {
      messageId: randomUUID(),
      contextId: "",
      taskId: "",
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: "text", value: text },
          metadata: undefined,
          filename: "",
          mediaType: "text/plain",
        },
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
      ...extra,
    },
    configuration: undefined,
    metadata: undefined,
  };
}

interface RpcBody {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The server's JSON-RPC envelope; `Response.json()` is untyped. */
async function rpcBody(res: Response): Promise<RpcBody> {
  const body: unknown = await res.json();
  return body as RpcBody;
}

interface Running {
  base: string;
  github: FakePoolGitHub;
  client: Client;
}

describe("A2A v1 server adapter", () => {
  const servers: HttpServer[] = [];

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
  });

  const openPolicy: ActionPolicy = { readOnly: false, deny: [] };
  const noAudit = { trackMutation: async <T>(_meta: unknown, fn: () => Promise<T>) => fn() };

  async function start(
    streamPollMs = 60_000,
    guards: Pick<PoolRequestHandlerOptions, "actionPolicy" | "audit"> = {
      actionPolicy: () => openPolicy,
      audit: noAudit,
    }
  ): Promise<Running> {
    const github = new FakePoolGitHub();
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const agentCard = buildAgentCard({ baseUrl: base, version: "9.9.9" });
    const requestHandler = new PoolRequestHandler(
      new A2ATaskPool(github.factory, { projectId: github.projectId, label: "a2a" }, logger),
      agentCard,
      { streamPollMs, ...guards }
    );
    const server = new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      { on: vi.fn(), getStats: vi.fn(() => ({})) } as unknown as EventSubscriptionManager,
      { getStats: vi.fn(async () => ({})) } as unknown as EventStore,
      {
        port,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        a2a: { requestHandler, agentCard },
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      new StubAuthenticator()
    );
    await server.start();
    servers.push(server);
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        transports: [new JsonRpcTransportFactory({ fetchImpl: authedFetch })],
        cardResolver: new DefaultAgentCardResolver({ fetchImpl: authedFetch }),
      })
    );
    return { base, github, client: await factory.createFromUrl(base) };
  }

  async function rpc(base: string, method: string, params: unknown, headers = BEARER) {
    return fetch(`${base}/a2a`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "A2A-Version": "1.0", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }

  it("publishes a valid v1 agent card without credentials", async () => {
    const { base } = await start();

    const res = await fetch(`${base}/.well-known/agent-card.json`);

    expect(res.status).toBe(200);
    const card = AgentCard.fromJSON(await res.json());
    expect(card.supportedInterfaces).toEqual([
      { url: `${base}/a2a`, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" },
    ]);
    expect(card.capabilities).toMatchObject({ streaming: true, pushNotifications: false });
    expect(card.skills.map((s) => s.id).sort()).toEqual(["create_task", "track_task"]);
    expect(card.securitySchemes.bearer?.scheme).toMatchObject({
      $case: "httpAuthSecurityScheme",
      value: { scheme: "Bearer" },
    });
    expect(card.securityRequirements).toHaveLength(1);
  });

  it("refuses the JSON-RPC endpoint without a valid credential and creates nothing", async () => {
    const { base, github } = await start();

    const anonymous = await rpc(base, "SendMessage", message("do it"), {} as typeof BEARER);
    const wrong = await rpc(base, "SendMessage", message("do it"), {
      Authorization: "Bearer bad",
    });

    expect(anonymous.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(github.issues).toHaveLength(0);
  });

  it("walks a delegated task through send -> get -> list -> cancel with the SDK client", async () => {
    const { client, github } = await start();

    const sent = (await client.sendMessage(
      message("Add rate limiting\n\nLimit /export to 10 requests per second.", {
        contextId: "project-x",
      })
    )) as Task;

    expect(sent.id).toBe("1");
    expect(sent.contextId).toBe("project-x");
    expect(sent.status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
    expect(github.get(1)).toMatchObject({ title: "Add rate limiting", inProject: true });
    expect(github.get(1).body).toContain("Limit /export to 10 requests per second.");

    const fetched = await client.getTask({ tenant: "", id: "1", historyLength: undefined });
    expect(fetched.status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
    expect(fetched.contextId).toBe("project-x");

    await client.sendMessage(message("Second task"));
    const listed = await client.listTasks({
      tenant: "",
      contextId: "",
      status: TaskState.TASK_STATE_UNSPECIFIED,
      pageSize: undefined,
      pageToken: "",
      historyLength: undefined,
      statusTimestampAfter: undefined,
      includeArtifacts: undefined,
    });
    expect(listed.tasks.map((t) => t.id)).toEqual(["1", "2"]);

    const canceled = await client.cancelTask({ tenant: "", id: "1", metadata: undefined });
    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(github.get(1)).toMatchObject({ state: "CLOSED", stateReason: "NOT_PLANNED" });
    expect((await client.getTask({ tenant: "", id: "1" })).status?.state).toBe(
      TaskState.TASK_STATE_CANCELED
    );
  });

  it("refuses to cancel a claimed task with the spec's TaskNotCancelable error and leaves it running", async () => {
    const { base, github } = await start();
    github.seed("Fix flaky test");
    github.claim(1, "w-1");

    const res = await rpc(base, "CancelTask", { id: "1" });
    const body = await rpcBody(res);

    expect(body.error?.code).toBe(-32002);
    expect(body.error?.message).toContain("claimed by agent w-1");
    expect(github.get(1).state).toBe("OPEN");
  });

  it("a read-only server refuses SendMessage and CancelTask, creates no issue, and audits the refusal", async () => {
    const recorded: { meta: { tool: string; action: string; actor?: string }; error?: string }[] =
      [];
    const audit = {
      trackMutation: async <T>(
        meta: { tool: string; action: string; actor?: string },
        fn: () => Promise<T>,
        failureOf?: (result: T) => string | undefined
      ) => {
        const result = await fn();
        recorded.push({ meta, error: failureOf?.(result) });
        return result;
      },
    };
    const { base, github, client } = await start(60_000, {
      actionPolicy: () => ({ readOnly: true, deny: [] }),
      audit,
    });
    github.seed("Existing task");

    const sent = await client.sendMessage(message("do it")).then(
      () => undefined,
      (error: Error) => error
    );
    const canceled = await rpcBody(await rpc(base, "CancelTask", { id: "1" }));

    expect(sent?.message).toContain("MCP_READ_ONLY");
    expect(canceled.error?.message).toContain("MCP_READ_ONLY");
    expect(github.issues).toHaveLength(1);
    expect(github.get(1).state).toBe("OPEN");
    expect(
      recorded.map((r) => [r.meta.tool, r.meta.action, r.error?.startsWith("PolicyDenied")])
    ).toEqual([
      ["a2a", "send_message", true],
      ["a2a", "cancel_task", true],
    ]);
  });

  it("answers the spec's error codes for unknown tasks, bad ids and unsupported methods", async () => {
    const { base } = await start();
    const call = async (method: string, params: unknown) => {
      const { error } = await rpcBody(await rpc(base, method, params));
      if (!error) throw new Error(`${method} unexpectedly succeeded`);
      return error;
    };

    expect((await call("GetTask", { id: "99" })).code).toBe(-32001);
    const badId = await call("GetTask", { id: "issue-42" });
    expect(badId.code).toBe(-32602);
    expect(badId.message).toContain("GitHub issue number as a digit string");
    expect(
      (await call("CreateTaskPushNotificationConfig", { taskId: "1", url: "https://x" })).code
    ).toBe(-32003);
    expect((await call("GetExtendedAgentCard", {})).code).toBe(-32007);
    expect((await call("NoSuchMethod", {})).code).toBe(-32601);
  });

  it("rejects a request for a protocol version it does not implement", async () => {
    const { base } = await start();

    const res = await fetch(`${base}/a2a`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "A2A-Version": "0.3", ...BEARER },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "GetTask", params: { id: "1" } }),
    });
    const body = await rpcBody(res);

    expect(body.id).toBe(5);
    expect(body.error?.code).toBe(-32009);
  });

  it("pages tasks with the spec's cursor and rejects an out-of-range page size", async () => {
    const { client, github } = await start();
    for (let i = 1; i <= 5; i++) github.seed(`task ${i}`);
    const list = (pageToken: string) =>
      client.listTasks({
        tenant: "",
        contextId: "",
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageSize: 2,
        pageToken,
        historyLength: undefined,
        statusTimestampAfter: undefined,
        includeArtifacts: undefined,
      });

    const first = await list("");
    const second = await list(first.nextPageToken);
    const third = await list(second.nextPageToken);

    expect([first, second, third].map((p) => p.tasks.map((t) => t.id))).toEqual([
      ["1", "2"],
      ["3", "4"],
      ["5"],
    ]);
    expect(third.nextPageToken).toBe("");
    await expect(
      client.listTasks({
        tenant: "",
        contextId: "",
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageSize: 101,
        pageToken: "",
        historyLength: undefined,
        statusTimestampAfter: undefined,
        includeArtifacts: undefined,
      })
    ).rejects.toThrow(/pageSize/);
  });

  it("returns the reviewer's feedback as the input-required reason and the PR as an artifact when done", async () => {
    const { client, github } = await start();
    await client.sendMessage(message("Ship the report"));

    github.reject(1, "Missing tests for the empty report");
    const needsInput = await client.getTask({ tenant: "", id: "1" });
    expect(needsInput.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(needsInput.status?.message?.parts[0]?.content).toEqual({
      $case: "text",
      value: "Missing tests for the empty report",
    });

    // The client answers; the answer is recorded on the issue for the next agent.
    await client.sendMessage(message("Use fixtures from tests/reports", { taskId: "1" }));
    expect(github.get(1).comments.at(-1)?.body).toContain("Use fixtures from tests/reports");

    github.complete(1, 321);
    const done = await client.getTask({ tenant: "", id: "1" });
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(done.artifacts).toHaveLength(1);
    expect(done.artifacts[0]?.parts[0]?.content).toEqual({
      $case: "url",
      value: "https://github.com/acme/platform/pull/321",
    });
  });

  it("streams status updates driven by task events, then artifacts and the terminal state", async () => {
    const { client, github } = await start();
    const events: StreamResponse[] = [];
    const collected = (async () => {
      for await (const event of client.sendMessageStream(message("Stream me"))) {
        events.push(event);
        if (events.length === 1) {
          // First event is the task itself; now an agent works on it.
          github.claim(1, "w-1");
          domainEventBus.publish(
            TaskCheckedOutEvent.create({
              agentId: "w-1",
              issueNumber: 1,
              issueTitle: "Stream me",
              branchSuggestion: "b",
            })
          );
        }
        const status =
          event.payload?.$case === "statusUpdate" ? event.payload.value.status : undefined;
        if (status?.state === TaskState.TASK_STATE_WORKING) {
          github.complete(1, 55);
          domainEventBus.publish(
            TaskCompletedEvent.create({
              agentId: "w-1",
              issueNumber: 1,
              summary: "done",
              prNumber: 55,
            })
          );
        }
      }
    })();
    await collected;

    expect(events.map((e) => e.payload?.$case)).toEqual([
      "task",
      "statusUpdate",
      "artifactUpdate",
      "statusUpdate",
    ]);
    const states = events.flatMap((e) =>
      e.payload?.$case === "statusUpdate" ? [e.payload.value.status?.state] : []
    );
    expect(states).toEqual([TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_COMPLETED]);
  });

  it("notices a task closed elsewhere without any event, so a stream cannot hang forever", async () => {
    const { client, github } = await start(40);
    await client.sendMessage(message("Closed by a human"));
    const seen: Array<TaskState | undefined> = [];

    const subscription = (async () => {
      for await (const event of client.resubscribeTask({ tenant: "", id: "1" })) {
        if (event.payload?.$case === "task") {
          // A human closes the issue on GitHub: no domain event is published.
          github.complete(1, 3);
        }
        if (event.payload?.$case === "statusUpdate") seen.push(event.payload.value.status?.state);
      }
    })();
    await subscription;

    expect(seen).toEqual([TaskState.TASK_STATE_COMPLETED]);
  });

  it("refuses to subscribe to a task that is already finished", async () => {
    const { client, github } = await start();
    await client.sendMessage(message("Already done"));
    github.complete(1, 9);

    const subscribe = async () => {
      for await (const _ of client.resubscribeTask({ tenant: "", id: "1" })) {
        // not reached
      }
    };

    await expect(subscribe()).rejects.toThrow(/already completed/);
  });

  describe("composition", () => {
    it("refuses to start A2A without a pool project instead of accepting tasks nobody can claim", () => {
      const github = new FakePoolGitHub();
      expect(() =>
        createA2aConfig(
          github.factory,
          {
            projectId: "",
            label: "a2a",
            publicUrl: "",
            host: "127.0.0.1",
            port: 3001,
            version: "1.0.0",
          },
          { actionPolicy: () => openPolicy, audit: noAudit }
        )
      ).toThrow(/A2A_PROJECT_ID/);
    });

    it("advertises the configured public URL, else where the server listens", () => {
      expect(a2aBaseUrl({ publicUrl: "https://pm.example.com/", host: "0.0.0.0", port: 1 })).toBe(
        "https://pm.example.com"
      );
      expect(a2aBaseUrl({ publicUrl: "", host: "0.0.0.0", port: 3001 })).toBe(
        "http://localhost:3001"
      );
      expect(a2aBaseUrl({ publicUrl: "", host: "10.1.2.3", port: 3001 })).toBe(
        "http://10.1.2.3:3001"
      );
    });
  });
});
