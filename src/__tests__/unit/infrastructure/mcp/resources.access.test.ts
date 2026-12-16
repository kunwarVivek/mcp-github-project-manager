import type { McpServer } from "@modelcontextprotocol/server";
import { ProtocolError } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../../domain/agent-orchestration-types";
import { runAsCaller } from "../../../../infrastructure/mcp/caller-context";
import type { RegisterResourcesDeps } from "../../../../infrastructure/mcp/resources";
import { registerResources } from "../../../../infrastructure/mcp/resources";
import type { ToolPreset } from "../../../../infrastructure/tools/compound/tool-presets";

type Read = (
  uri: URL,
  variables: Record<string, string>
) => Promise<{ contents: { text: string }[] }>;

const OWNERS: Record<string, string | undefined> = {
  "a-alice": "alice",
  "a-bob": "bob",
  "a-local": undefined,
};
const AGENTS = Object.entries(OWNERS).map(([agentId, ownerPrincipal]) => ({
  agentId,
  ownerPrincipal,
})) as unknown as Agent[];

function setup(toolPreset?: ToolPreset) {
  const readers: Record<string, Read> = {};
  const server = {
    registerResource: (name: string, _t: unknown, _m: unknown, cb: Read) => {
      readers[name] = cb;
    },
  } as unknown as McpServer;
  const list = vi.fn().mockResolvedValue({ items: [] });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  registerResources(server, {
    service: {},
    toolRegistry: {},
    agentStore: { listAgents: async () => AGENTS },
    aiFactory: {},
    logger,
    serverVersion: "t",
    toolPreset,
    agentOwner: async (id: string) => ({ found: id in OWNERS, ownerPrincipal: OWNERS[id] }),
    orchestratorPrincipals: () => ["boss"],
    attention: { insights: { list }, projectId: "P" },
  } as unknown as RegisterResourcesDeps);
  return { readers, list };
}

const asCaller = <T>(principal: string | undefined, fn: () => Promise<T>) =>
  runAsCaller(principal, fn);

describe("resource access gates", () => {
  it("refuses another principal's worker digest with a typed PolicyDenied, allows its own", async () => {
    const { readers, list } = setup();
    const uri = new URL("github://attention/worker/a-bob");
    const err = await asCaller("alice", () =>
      readers["attention-worker"](uri, { agentId: "a-bob" })
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect(err.data).toMatchObject({ code: "PolicyDenied", policy: "agent-ownership" });
    expect(list).not.toHaveBeenCalled();

    await asCaller("alice", () =>
      readers["attention-worker"](new URL("github://attention/worker/a-alice"), {
        agentId: "a-alice",
      })
    );
    expect(list).toHaveBeenCalledOnce();
  });

  it("lists only the principal's own agents on github://agents and never leaks other owners", async () => {
    const { readers } = setup();
    const read = async (p: string | undefined) =>
      JSON.parse(
        (await asCaller(p, () => readers.agents(new URL("github://agents"), {}))).contents[0].text
      ) as { agentId: string; ownerPrincipal?: string }[];
    expect((await read("alice")).map((a) => a.agentId)).toEqual(["a-alice"]);
    const boss = await read("boss");
    expect(boss.map((a) => a.agentId).sort()).toEqual(["a-alice", "a-bob", "a-local"]);
    expect(boss.some((a) => a.ownerPrincipal !== undefined)).toBe(false);
    expect(await read(undefined)).toHaveLength(3);
  });

  it("a preset session cannot read a resource or digest role outside its preset", async () => {
    const { readers } = setup("worker");
    const denied = await readers
      .attention(new URL("github://attention/exec"), { role: "exec" })
      .catch((e) => e);
    expect(denied.data).toMatchObject({ code: "PolicyDenied", policy: "preset", role: "exec" });
    const noAgents = await readers.agents(new URL("github://agents"), {}).catch((e) => e);
    expect(noAgents.data).toMatchObject({ code: "PolicyDenied", tool: "agent_manage" });
    await expect(
      readers.attention(new URL("github://attention/worker"), { role: "worker" })
    ).resolves.toBeDefined();
  });
});
