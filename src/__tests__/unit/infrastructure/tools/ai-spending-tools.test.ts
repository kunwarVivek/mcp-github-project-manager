import { afterEach, describe, expect, it, vi } from "vitest";
import { isAiSpendingCall } from "../../../../infrastructure/tools/ai-spending-tools";

describe("isAiSpendingCall get_task_context", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("spends by default", () => {
    expect(isAiSpendingCall("agent_work", { action: "get_task_context" })).toBe(true);
  });

  it("does not spend when AGENT_AI_CONTEXT=false", () => {
    vi.stubEnv("AGENT_AI_CONTEXT", "false");
    expect(isAiSpendingCall("agent_work", { action: "get_task_context" })).toBe(false);
    expect(isAiSpendingCall("agent_work", { action: "checkout_task", strategy: "ai" })).toBe(true);
  });
});
