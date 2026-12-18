import nock from "nock";
import { container } from "tsyringe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { configureContainer } from "../../../container";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type { ILogger } from "../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../infrastructure/observability/MutationAuditLog";
import { registerCompoundExecutors } from "../../../infrastructure/tools/compound/register-executors";
import { ToolRegistry } from "../../../infrastructure/tools/ToolRegistry";
import { partialFake } from "../../helpers/aiFakes";
import { tokenAuth } from "../../helpers/githubAuth";
import { outputViolations } from "../../helpers/outputContract";
import { getActionCatalog, minimalArgs } from "../utils/action-catalog";
import { installGitHubStub } from "../utils/github-stub";

/**
 * Output contract: EVERY action of every tool (derived from the registry) is driven through the real
 * dispatcher with the sweep's minimal arguments, the container wired as in production, and GitHub and
 * the AI providers stubbed at the HTTP boundary. Each action must end in exactly one category:
 *
 *  - success: a non-error result whose `structuredContent` satisfies the FULL output schema
 *    (the contract `holdToOutputSchema` enforces);
 *  - refusal: an `ok:false` result (`isError`) whose `structuredContent` satisfies it too;
 *  - allow-listed: an `isError` result without structured content, with a concrete reason below.
 *
 * An action that is only an error and is not allow-listed fails, and so does an allow-listed action
 * that now returns structured content (a stale entry): the list can only shrink.
 */

/** Actions that cannot reach a structured result under the stub, with the reason. */
const ALLOWED_ERROR_ONLY: Record<string, string> = {};

/** Arguments the sweep's minimal generator cannot know: a default project the test env lacks. */
const ARG_OVERRIDES: Record<string, Record<string, unknown>> = {
  "insights.list": { projectId: "x" },
  "insights.list_all": { projectId: "x" },
  "insights.ack": { projectId: "x" },
  "insights.snooze": { projectId: "x" },
  "insights.unsnooze": { projectId: "x" },
  "analytics.sprint_health": { sprintId: "x" },
  // The service applies the default project after it identified the agent (projectDefault "service").
  "agent_work.checkout_task": { projectId: "x" },
};

type Category = "success" | "refusal" | "error-only";

describe("published output schemas", () => {
  beforeEach(async () => {
    vi.useRealTimers();
    installGitHubStub(() => undefined);
    configureContainer(tokenAuth(), "test-owner", "test-repo");
    registerCompoundExecutors(ToolRegistry.getInstance());
    // The sweep's minimal arguments name the agent "x": register it, so the agent actions run past
    // AGENT_NOT_FOUND (the registry lives on a branch of the stubbed repository).
    await container.resolve<AgentStore>("AgentStore").createAgent({
      id: "x",
      name: "x",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [],
      status: "idle",
      registeredAt: "2026-01-01T00:00:00Z",
    });
  }, 30000);

  it("accounts for every action of every tool and validates what it returns", async () => {
    const dispatcher = new ToolDispatcher({
      registry: ToolRegistry.getInstance(),
      budget: () => partialFake({}),
      audit: createMutationAuditLog({ enabled: false, path: "unused" }),
      logger: partialFake<ILogger>({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      policy: () => ({ readOnly: false, deny: [] }),
      rateLimit: () => undefined,
    });

    const catalog = getActionCatalog();
    const categories: Record<string, Category> = {};
    const errorText: Record<string, string> = {};
    const violations: string[] = [];
    const unstructured: string[] = [];

    for (const { tool, action } of catalog) {
      const label = `${tool}.${action}`;
      const args = { ...minimalArgs(tool, action), ...ARG_OVERRIDES[label] };
      let result: Awaited<ReturnType<typeof dispatcher.dispatch>>;
      try {
        result = await dispatcher.dispatch(tool, args);
      } catch {
        categories[label] = "error-only"; // a protocol-level refusal carries no structured content
        continue;
      }
      if (result.structuredContent === undefined) {
        errorText[label] = JSON.stringify(result.content).slice(0, 200);
        if (!result.isError) unstructured.push(label);
        categories[label] = "error-only";
        continue;
      }
      const issues = await outputViolations(tool, result.structuredContent);
      if (issues === undefined) {
        unstructured.push(`${label} (tool publishes no output schema)`);
        continue;
      }
      if (issues.length > 0) violations.push(`${label}: ${issues.join("; ")}`);
      categories[label] = result.isError ? "refusal" : "success";
    }

    const unaccounted = catalog
      .map(({ tool, action }) => `${tool}.${action}`)
      .filter((label) => categories[label] === "error-only" && !(label in ALLOWED_ERROR_ONLY))
      .map((label) => `${label}: ${errorText[label] ?? "threw a protocol error"}`);
    const stale = Object.keys(ALLOWED_ERROR_ONLY).filter(
      (label) => categories[label] !== "error-only"
    );

    expect(unstructured, "non-error results with no structuredContent").toEqual([]);
    expect(violations, "results that break the full output schema").toEqual([]);
    expect(unaccounted, "actions that only ever error and are not allow-listed").toEqual([]);
    expect(stale, "allow-listed actions that now return structured content").toEqual([]);
    expect(Object.keys(categories).length).toBe(catalog.length);
    nock.cleanAll();
  }, 120000);
});
