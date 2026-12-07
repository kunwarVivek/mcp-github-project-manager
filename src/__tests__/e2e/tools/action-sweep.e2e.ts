import { writeFileSync } from "node:fs";
import { join } from "node:path";
import nock from "nock";
import { afterAll, describe, expect, it, vi } from "vitest";
import { registerCompoundExecutors } from "../../../infrastructure/tools/compound/register-executors";
import { specTools } from "../../../infrastructure/tools/compound/tools";
import { ToolRegistry } from "../../../infrastructure/tools/ToolRegistry";
import {
  getActionCatalog,
  getToolCatalog,
  minimalArgs,
  PUBLISHED_SURFACE,
  requiredParams,
} from "../utils/action-catalog";

/**
 * Action sweep: every action of every public tool, invoked with the minimal
 * VALID arguments of its own strict schema (`minimalArgs`), parsed by the
 * tool's schema exactly as the server's guard does before a handler runs.
 *
 * What this verifies is ROUTING and ARGUMENT VALIDATION, not business
 * correctness: each advertised action reaches a handler and does not crash or
 * hang on minimal valid input, and an action with required parameters is
 * refused by its schema when they are missing. Whether an action does the right thing with valid input is the job
 * of the unit and service suites.
 *
 * The tool e2e suites need live GitHub credentials and skip without them, so
 * in CI most of the MCP surface was never executed. This sweep closes that gap
 * without any credentials: it drives the same registry and the same compound
 * executors the server uses, with the GitHub API stubbed at the HTTP boundary.
 *
 * It fails on, per action:
 *
 *  1. UNROUTED: the schema advertises an action with no handler (the client
 *     would get "Unknown <tool> action").
 *  2. CRASH BEFORE ANY REQUEST: an unguarded access on valid minimal input
 *     (TypeError / ReferenceError / RangeError). A failure AFTER a request was
 *     made is only reported, because there the shape of the stubbed response -
 *     not the product - decides the outcome.
 *  3. TIMEOUT: the call did not settle within the per-action budget.
 *
 * Tools with no `action` enum (`discover_tools`) are executed by a separate
 * explicit test.
 */

type Status =
  | "ok"
  | "graceful-error"
  | "unrouted"
  | "crash-before-request"
  | "crash-after-request"
  | "timeout";

interface ActionOutcome {
  tool: string;
  action: string;
  status: Status;
  error?: string;
  errorType?: string;
  requestedGitHub: boolean;
}

const REPORT_PATH =
  process.env.E2E_ACTION_REPORT ??
  join(process.cwd(), "src/__tests__/e2e/action-sweep-report.json");

/** A response that satisfies the common shapes the repository mappers read. */
function genericGraphQLResponse() {
  return {
    data: {
      organization: {
        projects: { nodes: [], totalCount: 0 },
        repositories: { nodes: [], totalCount: 0 },
        teams: { nodes: [], totalCount: 0 },
      },
      repository: {
        issues: { nodes: [], totalCount: 0 },
        milestones: { nodes: [], totalCount: 0 },
        labels: { nodes: [], totalCount: 0 },
        pullRequests: { nodes: [], totalCount: 0 },
        releases: { nodes: [], totalCount: 0 },
        workflows: { nodes: [], totalCount: 0 },
        branches: { nodes: [], totalCount: 0 },
        projectV2: null,
      },
      viewer: { login: "test-owner" },
      rateLimit: {
        remaining: 5000,
        limit: 5000,
        cost: 1,
        used: 0,
        resetAt: new Date("2026-01-01T00:00:00Z").toISOString(),
      },
      node: null,
    },
  };
}

const CRASH_TYPES = new Set(["TypeError", "ReferenceError", "RangeError"]);

/** Per-action budget. A call that exceeds it is reported, not waited on. */
const ACTION_TIMEOUT_MS = 30000;

class SchemaError extends Error {
  public override name = "SchemaError";
}

class TimeoutError extends Error {
  public override name = "TimeoutError";
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("MCP action sweep", () => {
  const outcomes: ActionOutcome[] = [];
  let githubRequests = 0;

  // NOTE: the interceptors are registered in beforeEach, not beforeAll. The
  // global setup file (src/__tests__/e2e/setup.ts) calls `nock.cleanAll()` in
  // its own beforeEach, so anything registered in a beforeAll is wiped before
  // the test body runs - which is why the first sweep run hit "disallowed net
  // connect" on every call.
  beforeEach(() => {
    // e2e/setup.ts freezes the clock for every e2e file. Under fake timers the per-action
    // timeout below can never fire and AI retry back-off never elapses, so one slow action would
    // hang the whole sweep instead of being reported as a timeout.
    vi.useRealTimers();
    nock.cleanAll();
    nock.disableNetConnect();

    nock("https://api.github.com")
      .persist()
      .get(/\/rate_limit/)
      .reply(200, () => {
        githubRequests++;
        return {
          resources: {
            core: { limit: 5000, used: 0, remaining: 5000, reset: 4102444800 },
          },
          rate: { limit: 5000, used: 0, remaining: 5000, reset: 4102444800 },
        };
      });

    nock("https://api.github.com")
      .persist()
      .post(/graphql/i)
      .reply(200, () => {
        githubRequests++;
        return genericGraphQLResponse();
      })
      .get(/.*/)
      .reply(200, () => {
        githubRequests++;
        return [];
      })
      .post(/.*/)
      .reply(200, () => {
        githubRequests++;
        return {};
      })
      .patch(/.*/)
      .reply(200, () => {
        githubRequests++;
        return {};
      });

    const registry = ToolRegistry.getInstance();
    registerCompoundExecutors(registry);
  }, 30000);

  afterEach(() => {
    nock.cleanAll();
  });

  afterAll(() => {
    nock.cleanAll();
    nock.enableNetConnect();

    const summary = getToolCatalog().map((entry) => {
      const rows = outcomes.filter((o) => o.tool === entry.tool);
      return {
        tool: entry.tool,
        actions: entry.actions.length,
        ok: rows.filter((o) => o.status === "ok").length,
        gracefulError: rows.filter((o) => o.status === "graceful-error").length,
        unrouted: rows.filter((o) => o.status === "unrouted").length,
        crashBeforeRequest: rows.filter((o) => o.status === "crash-before-request").length,
        crashAfterRequest: rows.filter((o) => o.status === "crash-after-request").length,
        timeout: rows.filter((o) => o.status === "timeout").length,
      };
    });

    writeFileSync(
      REPORT_PATH,
      `${JSON.stringify({ generatedAt: new Date().toISOString(), summary, outcomes }, null, 2)}\n`
    );
  });

  it("publishes a surface of 21 tools and 191 actions", () => {
    const tools = getToolCatalog();
    const actions = getActionCatalog();

    expect(tools.length, "the public tool count changed - update README and docs/TOOLS.md").toBe(
      PUBLISHED_SURFACE.tools
    );
    expect(
      actions.length,
      "the public action count changed - update README and docs/TOOLS.md"
    ).toBe(PUBLISHED_SURFACE.actions);
  });

  it("routes every advertised action with minimal valid arguments without crashing", async () => {
    const registry = ToolRegistry.getInstance();
    const catalog = getActionCatalog();

    const unrouted: ActionOutcome[] = [];
    const crashedBeforeRequest: ActionOutcome[] = [];
    const timedOut: ActionOutcome[] = [];
    const unsynthesizable: ActionOutcome[] = [];

    for (const entry of catalog) {
      const before = githubRequests;
      let outcome: ActionOutcome;

      try {
        // One slow action must not stall the whole sweep: the AI and GitHub
        // paths have retry policies, and a call that waits for them would
        // otherwise look like a hang.
        const args = minimalArgs(entry.tool, entry.action);
        const specTool = specTools.find((t) => t.name === entry.tool);
        const parsed = specTool?.schema.safeParse(args);
        if (parsed && !parsed.success) {
          throw new SchemaError(
            `${entry.tool}/${entry.action}: synthesized args ${JSON.stringify(args)} fail the schema: ${parsed.error.message}`
          );
        }
        const result = await withTimeout(
          registry.execute(entry.tool, parsed ? (parsed.data as Record<string, unknown>) : args),
          ACTION_TIMEOUT_MS,
          `${entry.tool}/${entry.action} timed out after ${ACTION_TIMEOUT_MS}ms`
        );
        outcome = {
          tool: entry.tool,
          action: entry.action,
          status: "ok",
          requestedGitHub: githubRequests > before,
        };
        expect(result, `${entry.tool}/${entry.action} returned nothing`).toBeDefined();
      } catch (error) {
        const errorType = error instanceof Error ? error.name : typeof error;
        const message = error instanceof Error ? error.message : String(error);
        const requestedGitHub = githubRequests > before;

        if (errorType === "SchemaError") {
          outcome = {
            tool: entry.tool,
            action: entry.action,
            status: "graceful-error",
            error: message,
            errorType,
            requestedGitHub,
          };
          unsynthesizable.push(outcome);
        } else if (errorType === "TimeoutError") {
          outcome = {
            tool: entry.tool,
            action: entry.action,
            status: "timeout",
            error: message,
            errorType,
            requestedGitHub: githubRequests > before,
          };
          timedOut.push(outcome);
        } else if (/Unknown .* action/i.test(message)) {
          outcome = {
            tool: entry.tool,
            action: entry.action,
            status: "unrouted",
            error: message,
            errorType,
            requestedGitHub,
          };
          unrouted.push(outcome);
        } else if (CRASH_TYPES.has(errorType)) {
          outcome = {
            tool: entry.tool,
            action: entry.action,
            status: requestedGitHub ? "crash-after-request" : "crash-before-request",
            error: message,
            errorType,
            requestedGitHub,
          };
          if (!requestedGitHub) crashedBeforeRequest.push(outcome);
        } else {
          outcome = {
            tool: entry.tool,
            action: entry.action,
            status: "graceful-error",
            error: message,
            errorType,
            requestedGitHub,
          };
        }
      }

      outcomes.push(outcome);
    }

    // The sweep must be able to build a valid call for every action.
    expect(
      unsynthesizable.map((o) => o.error),
      "actions whose minimal arguments could not be derived from their schema"
    ).toEqual([]);

    // A schema that advertises an action with no handler: the client would
    // call it and get "Unknown <tool> action".
    expect(
      unrouted.map((o) => `${o.tool}/${o.action}`),
      "advertised actions with no handler"
    ).toEqual([]);

    // An unguarded access on a missing argument, before any request went out.
    expect(
      crashedBeforeRequest.map((o) => `${o.tool}/${o.action} (${o.error})`),
      "actions that crash on a missing argument instead of failing gracefully"
    ).toEqual([]);

    // A call that never settles is a hang the client would see; it must fail the sweep, not just
    // be reported.
    expect(
      timedOut.map((o) => `${o.tool}/${o.action} (${o.error})`),
      "actions that exceeded the per-action budget"
    ).toEqual([]);

    // The sweep must have attempted every action in the catalog.
    expect(outcomes.length).toBe(catalog.length);
  }, 900000);

  it("refuses a call that omits a required parameter before any handler runs", () => {
    const missing: string[] = [];
    for (const tool of specTools) {
      for (const spec of tool.specs) {
        // A defaulted projectId is filled from PROJECT_ID by the dispatcher (or refused with
        // PROJECT_REQUIRED there), so the published schema rightly accepts a call without it.
        const required = requiredParams(tool.name, spec.name).filter(
          (param) => !(param === "projectId" && tool.projectDefaulted.has(spec.name))
        );
        for (const param of required) {
          const args = minimalArgs(tool.name, spec.name);
          delete args[param];
          const parsed = tool.schema.safeParse(args);
          const named = !parsed.success && JSON.stringify(parsed.error.issues).includes(param);
          if (!named) missing.push(`${tool.name}/${spec.name} accepts a call without '${param}'`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  // Tools without an `action` discriminator are invisible to the action sweep above, so each one
  // is executed here explicitly. Today that is `discover_tools`, which takes `domain` / `query`.
  it("executes every tool that has no action enum", async () => {
    const registry = ToolRegistry.getInstance();
    const actionless = getToolCatalog().filter((entry) => entry.actions.length === 0);

    expect(actionless.map((entry) => entry.tool)).toEqual(["discover_tools"]);

    const everything = (await registry.execute("discover_tools", {})) as Record<string, unknown>;
    expect(everything).toHaveProperty("issues");

    const issues = (await registry.execute("discover_tools", { domain: "issues" })) as {
      tool: string;
      actions: string[];
    };
    expect(issues.tool).toBe("manage_issues");
    expect(issues.actions).toContain("create");

    const search = (await registry.execute("discover_tools", { query: "milestone" })) as Record<
      string,
      unknown
    >;
    expect(Object.keys(search)).toContain("milestones");
  });
});
