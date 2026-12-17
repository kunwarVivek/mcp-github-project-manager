import { SdkErrorCode } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SeedClient, SeedStartError } from "../../../../scripts/seed/runtime/client";

/**
 * The server child, stubbed at the SDK's transport seam: the real SDK client runs its real
 * handshake (the `initialize` request, its timeout, its close of a failed connect) against a child
 * whose behaviour the test scripts, one entry per start.
 */
const children = vi.hoisted(() => {
  type Behaviour = "answers" | "silent" | "exits";
  type Params = { command: string; args: string[]; env: Record<string, string> };
  type Message = { id?: number; method?: string; params?: { protocolVersion?: string } };

  const script: Behaviour[] = [];
  const spawned: ScriptedTransport[] = [];

  class ScriptedTransport {
    pid = null;
    closed = false;
    onmessage?: (message: unknown) => void;
    onclose?: () => void;
    private readonly behaviour: Behaviour;

    constructor(readonly params: Params) {
      this.behaviour = script.shift() ?? "answers";
      spawned.push(this);
    }

    async start(): Promise<void> {}

    async send(message: Message): Promise<void> {
      if (message.method !== "initialize") return;
      if (this.behaviour === "answers") {
        queueMicrotask(() =>
          this.onmessage?.({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion,
              capabilities: {},
              serverInfo: { name: "fake", version: "0" },
            },
          })
        );
      }
      if (this.behaviour === "exits") queueMicrotask(() => this.close());
    }

    async close(): Promise<void> {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    }
  }
  return { script, spawned, ScriptedTransport };
});

vi.mock("@modelcontextprotocol/client/stdio", () => ({
  StdioClientTransport: children.ScriptedTransport,
}));

const started: SeedClient[] = [];
const stderr: string[] = [];

beforeEach(() => {
  children.script.length = 0;
  children.spawned.length = 0;
  stderr.length = 0;
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(started.splice(0).map((client) => client.close()));
});

/** A 20 ms deadline: the silent child is the case under test, a healthy one answers at once. */
const start = async (options: { env?: Record<string, string> } = {}) => {
  const client = await SeedClient.start({
    serverCmd: "node build/bin.js",
    startTimeoutMs: 20,
    ...options,
  });
  started.push(client);
  return client;
};

describe("starting a server child", () => {
  it("starts a sibling once more when the first stays silent through the deadline, and says so", async () => {
    children.script.push("answers", "silent", "answers");
    const client = await start({ env: { SEED_MARK: "1" } });

    const sibling = await client.sibling({ AI_PROVIDER: "none" });
    started.push(sibling);

    const [, silent, retry] = children.spawned;
    expect(children.spawned).toHaveLength(3);
    // The silent child is closed, not left running; the second start is the same server.
    expect(silent?.closed).toBe(true);
    expect(retry?.params).toEqual(silent?.params);
    expect(retry?.params.env).toMatchObject({ SEED_MARK: "1", AI_PROVIDER: "none" });
    expect(stderr.join("")).toMatch(
      /server start stalled: .*no reply to initialize within 20 ms.*starting it once more/
    );
  });

  it("names the server, the deadline and the host when it is silent on both starts", async () => {
    children.script.push("silent", "silent");

    const error = await start().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(SeedStartError);
    const failure = error as SeedStartError;
    expect(failure.attempts).toBe(2);
    expect(failure.message).toMatch(/^server start failed after 2 attempts: /);
    expect(failure.message).toContain("alive but sent no reply to initialize within 20 ms");
    expect(failure.message).toContain("node build/bin.js");
    expect(failure.message).toMatch(/host load [\d. ]+, \d+ of \d+ MB memory free/);
    expect(failure.cause).toMatchObject({ code: SdkErrorCode.RequestTimeout });
    expect(children.spawned.map((child) => child.closed)).toEqual([true, true]);
  });

  it("does not start a second server when the first one exits", async () => {
    children.script.push("exits");

    const error = await start().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(SeedStartError);
    const failure = error as SeedStartError;
    expect(failure.attempts).toBe(1);
    expect(failure.message).toMatch(/^server start failed \(node build\/bin\.js\): .*closed/i);
    expect(failure.cause).toMatchObject({ code: SdkErrorCode.ConnectionClosed });
    expect(children.spawned).toHaveLength(1);
  });
});
