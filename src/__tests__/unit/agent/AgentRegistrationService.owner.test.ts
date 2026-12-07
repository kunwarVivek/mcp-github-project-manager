import { describe, expect, it } from "vitest";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { runAsCaller } from "../../../infrastructure/mcp/caller-context";
import {
  AgentRegistrationService,
  type RegisterAgentInput,
} from "../../../services/agent/AgentRegistrationService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const input: RegisterAgentInput = {
  name: "worker",
  role: "engineer",
  runtime: "claude-code",
  capabilities: [],
};

describe("agent ownership", () => {
  it("an agent registered by a remote principal records that principal as its owner", async () => {
    const store = new InMemoryAgentStore();

    const result = await runAsCaller("alice", () =>
      new AgentRegistrationService(store as unknown as AgentStore).register(input)
    );

    expect(result.ok).toBe(true);
    expect([...store.agents.values()][0]?.ownerPrincipal).toBe("alice");
  });

  it("an agent registered over stdio has no owner", async () => {
    const store = new InMemoryAgentStore();

    await new AgentRegistrationService(store as unknown as AgentStore).register(input);

    expect([...store.agents.values()][0]?.ownerPrincipal).toBeUndefined();
  });
});
