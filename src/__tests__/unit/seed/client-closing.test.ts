import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replayCleanup } from "../../../../scripts/seed/runtime/cleanup";
import { CLEANUP_SCOPE, SeedClient } from "../../../../scripts/seed/runtime/client";
import { Manifest } from "../../../../scripts/seed/runtime/context";

/** The SDK's client: every tool call the seed client really sends lands in `sent`. */
const sdk = vi.hoisted(() => {
  const sent: Array<{ server: number; name: string; args: Record<string, unknown> }> = [];
  let servers = 0;
  class FakeClient {
    private readonly server = ++servers;
    async connect(): Promise<void> {
      return undefined;
    }
    async callTool(params: { name: string; arguments: Record<string, unknown> }) {
      sent.push({ server: this.server, name: params.name, args: params.arguments });
      return { structuredContent: { ok: true, data: {}, nextActions: [] } };
    }
    async close(): Promise<void> {
      return undefined;
    }
  }
  return { sent, FakeClient };
});

vi.mock("@modelcontextprotocol/client", () => ({
  Client: sdk.FakeClient,
  StreamableHTTPClientTransport: class {},
}));
vi.mock("@modelcontextprotocol/client/stdio", () => ({
  StdioClientTransport: class {
    pid = null;
  },
}));

const dirs: string[] = [];
beforeEach(() => {
  sdk.sent.length = 0;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const start = () => SeedClient.start({ serverCmd: "fake-server" });
const turn = (requireReview: boolean) => ({ action: "update_policy", workLoop: { requireReview } });

describe("a seed client that is closing (a signal arrived)", () => {
  it("refuses a journey's call before it is sent, and still sends cleanup's", async () => {
    const client = await start();
    const journey = client.scoped("journey:ops-policy");
    await journey.call("system", turn(false));
    expect(sdk.sent).toHaveLength(1);

    client.startClosing();
    await expect(journey.call("system", turn(true))).rejects.toMatchObject({
      tool: "system",
      action: "update_policy",
      code: "closing",
    });
    await expect(journey.invoke("system", { action: "policy" })).rejects.toMatchObject({
      code: "closing",
    });
    // Nothing reached the server.
    expect(sdk.sent).toHaveLength(1);

    await client.scoped(CLEANUP_SCOPE).call("system", turn(true));
    expect(sdk.sent.map((s) => s.args)).toEqual([turn(false), turn(true)]);
  });

  it("closes the connection itself, and the siblings started before or after the signal", async () => {
    const client = await start();
    const before = await client.sibling({ SEED_EXTRA: "1" });
    client.startClosing();
    const after = await client.sibling({ SEED_EXTRA: "2" });

    for (const view of [client, before, after]) {
      await expect(view.call("system", { action: "health_check" })).rejects.toMatchObject({
        code: "closing",
      });
    }
    expect(sdk.sent).toEqual([]);
    // A sibling's cleanup scope is open, as the original's.
    await after.scoped(CLEANUP_SCOPE).call("system", { action: "health_check" });
    expect(sdk.sent).toHaveLength(1);
  });

  it("lets replayCleanup finish the entities the run made", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seed-closing-"));
    dirs.push(dir);
    const manifest = Manifest.create(dir, {
      runId: "20260101-000000",
      tier: "full",
      owner: "o",
      repo: "r",
    });
    manifest.record({
      domain: "journey:x",
      kind: "milestone",
      id: "7",
      number: 7,
      cleanup: { tool: "manage_milestones", args: { action: "delete", milestone: 7 } },
    });
    const client = await start();
    client.startClosing();

    const summary = await replayCleanup(client, manifest);
    expect(summary.failed).toEqual([]);
    expect(sdk.sent.map((s) => [s.name, s.args])).toEqual([
      ["manage_milestones", { action: "delete", milestone: 7 }],
    ]);
  });
});
