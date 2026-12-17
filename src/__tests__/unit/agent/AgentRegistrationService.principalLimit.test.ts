import { describe, expect, it } from "vitest";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { runAsCaller } from "../../../infrastructure/mcp/caller-context";
import { AgentRegistrationService } from "../../../services/agent/AgentRegistrationService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const LIMIT = 3;

function setup(orchestrators: string[] = []) {
  const store = new InMemoryAgentStore();
  const service = new AgentRegistrationService(
    store as unknown as AgentStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => orchestrators,
    () => LIMIT
  );
  const register = (principal: string | undefined, name: string) => {
    const call = () =>
      service.register({ name, role: "engineer", runtime: "claude-code", capabilities: [] });
    return principal === undefined ? call() : runAsCaller(principal, call);
  };
  return { store, service, register };
}

describe("register: live agents per principal", () => {
  it("refuses a new identity beyond the limit with PRINCIPAL_AGENT_LIMIT, and still resumes an existing one", async () => {
    const { register, store } = setup();
    for (const name of ["w1", "w2", "w3"]) expect((await register("alice", name)).ok).toBe(true);

    const refused = await register("alice", "w4");
    expect(refused).toMatchObject({ ok: false, code: "PRINCIPAL_AGENT_LIMIT", limit: LIMIT });
    expect(store.agents.size).toBe(LIMIT);

    const resumed = await register("alice", "w2");
    expect(resumed).toMatchObject({ ok: true, resumed: true });
  });

  it("counts per principal: another principal is unaffected", async () => {
    const { register } = setup();
    for (const name of ["w1", "w2", "w3"]) await register("alice", name);

    expect((await register("bob", "w1")).ok).toBe(true);
  });

  it("frees a slot when an agent is deregistered", async () => {
    const { register, service } = setup();
    const first = await register("alice", "w1");
    await register("alice", "w2");
    await register("alice", "w3");
    if (!first.ok) throw new Error(first.message);

    await runAsCaller("alice", () => service.deregister(first.agent.id));

    expect((await register("alice", "w4")).ok).toBe(true);
  });

  it("exempts orchestrator principals and the stdio operator", async () => {
    const { register } = setup(["boss"]);
    for (const name of ["w1", "w2", "w3", "w4", "w5"]) {
      expect((await register("boss", name)).ok).toBe(true);
      expect((await register(undefined, `local-${name}`)).ok).toBe(true);
    }
  });
});
