import { describe, expect, it, vi } from "vitest";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { runAsCaller } from "../../../../infrastructure/mcp/caller-context";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import {
  type AuditSink,
  createMutationAuditLog,
  type MutationAuditRecord,
} from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { agentWorkTool } from "../../../../infrastructure/tools/compound/tools/agent_work/schema";
import { partialFake } from "../../../helpers/aiFakes";

const agentWork = specToolDefinition(agentWorkTool, {
  title: "Agent Work",
  description: "d",
  group: "agents",
});

/** Agents as the registry holds them: who registered each (undefined = over stdio). */
const OWNERS: Record<string, string | undefined> = {
  "agent-alice": "alice",
  "agent-bob": "bob",
  "agent-stdio": undefined,
};

function setup(options: { orchestrators?: string[] } = {}) {
  const records: MutationAuditRecord[] = [];
  const sink: AuditSink = {
    append: (record) => {
      records.push(record);
    },
    flush: async () => undefined,
    close: async () => undefined,
  };
  const execute = vi.fn(async () => ({ ok: true, nextActions: [] }));
  const dispatcher = new ToolDispatcher({
    registry: {
      getTool: ((name: string) => (name === "agent_work" ? agentWork : undefined)) as never,
      execute,
    },
    budget: () => partialFake({}),
    audit: createMutationAuditLog({ enabled: true, path: "unused" }, sink),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    policy: () => ({ readOnly: false, deny: [] }),
    rateLimit: () => undefined,
    agentOwner: async (id) => ({ found: id in OWNERS, ownerPrincipal: OWNERS[id] }),
    orchestratorPrincipals: () => options.orchestrators ?? [],
  });
  return { dispatcher, records, execute };
}

const heartbeat = (agentId: string) => ({ action: "heartbeat", agentId, status: "working" });

describe("remote callers act only as their own agents", () => {
  it("refuses another principal's agent with PolicyDenied and audits both the principal and the agent", async () => {
    const { dispatcher, records, execute } = setup();

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("agent_work", heartbeat("agent-bob"))
    );

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({
      code: "PolicyDenied",
      agentId: "agent-bob",
      principal: "alice",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(records).toEqual([
      expect.objectContaining({ actor: "agent-bob", principal: "alice", outcome: "error" }),
    ]);
  });

  it("lets a principal act as the agent it registered, and audits principal next to the agent", async () => {
    const { dispatcher, records, execute } = setup();

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("agent_work", heartbeat("agent-alice"))
    );

    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(records[0]).toMatchObject({ actor: "agent-alice", principal: "alice" });
  });

  it("refuses a remote caller acting as an agent that was registered over stdio", async () => {
    const { dispatcher, execute } = setup();

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("agent_work", heartbeat("agent-stdio"))
    );

    expect(result._meta?.error).toMatchObject({ code: "PolicyDenied", policy: "agent-ownership" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses reads as another principal's agent too", async () => {
    const { dispatcher, execute } = setup();

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("agent_work", { action: "get_my_state", agentId: "agent-bob" })
    );

    expect(result._meta?.error).toMatchObject({ code: "PolicyDenied" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("lets a principal listed in REMOTE_ORCHESTRATOR_PRINCIPALS act as any agent", async () => {
    const { dispatcher, execute } = setup({ orchestrators: ["boss"] });

    const result = await runAsCaller("boss", () =>
      dispatcher.dispatch("agent_work", heartbeat("agent-bob"))
    );

    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("leaves stdio calls (no principal) unchanged", async () => {
    const { dispatcher, execute } = setup();

    const result = await dispatcher.dispatch("agent_work", heartbeat("agent-bob"));

    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("lets an unknown agent id through so the service answers AGENT_NOT_FOUND itself", async () => {
    const { dispatcher, execute } = setup();

    await runAsCaller("alice", () => dispatcher.dispatch("agent_work", heartbeat("agent-ghost")));

    expect(execute).toHaveBeenCalledTimes(1);
  });
});
