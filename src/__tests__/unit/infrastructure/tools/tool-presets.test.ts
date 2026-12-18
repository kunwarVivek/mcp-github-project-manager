import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compoundToolDefinitions,
  toJsonSchema,
  toMcpTool,
} from "../../../../infrastructure/tools/compound/compound-tool-definitions";
import {
  PRESET_TOOLS,
  TOOL_PRESETS,
  type ToolPreset,
} from "../../../../infrastructure/tools/compound/tool-presets";
import { executeDiscoverTools } from "../../../../infrastructure/tools/compound/tools/discover_tools/executor";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";

const registry = ToolRegistry.getInstance();
const listing = (preset: ToolPreset) => registry.getToolsForMCP(preset);
/** The input side of the listing: what the budgets below were set against. */
const bytes = (preset: ToolPreset) =>
  JSON.stringify(listing(preset).map(({ outputSchema: _output, ...tool }) => tool)).length;
/** The listed `outputSchema`s, budgeted apart from the inputs. */
const outputBytes = (preset: ToolPreset) =>
  JSON.stringify(listing(preset).map((tool) => tool.outputSchema ?? null)).length;
const names = (preset: ToolPreset) =>
  registry
    .getToolsForMCP(preset)
    .map((t) => t.name)
    .sort();

/**
 * Context-cost budget of `tools/list` (bead 3ib.10): measured 147 KB for `all`
 * after trimming (it was 248 KB). Re-baselined in wave 8 (bead 8s6) at 165.5 KB,
 * after `dryRun` on every destructive action and new scoping params; the budget is
 * that plus ~4% headroom, so a new action fits but a regression to repeated
 * per-action schemas does not.
 */
const ALL_BUDGET_BYTES = 172_000;
const WORKER_BUDGET_BYTES = 60_000;
/** The listing carries only the result envelope per tool (~270 B each); measured 5.7 KB for `all`, 3 KB for `worker`. */
const ALL_OUTPUT_BUDGET_BYTES = 6_500;
const WORKER_OUTPUT_BUDGET_BYTES = 2_500;

describe("role presets", () => {
  it("only name tools that exist, and always keep discover_tools", () => {
    const published = new Set(compoundToolDefinitions.map((t) => t.name));
    for (const [preset, tools] of Object.entries(PRESET_TOOLS)) {
      expect(
        tools.filter((t) => !published.has(t)),
        preset
      ).toEqual([]);
      expect(tools, preset).toContain("discover_tools");
    }
  });

  it("list exactly the tools of the role", () => {
    expect(names("worker")).toEqual(
      ["agent_work", "discover_tools", "insights", "manage_issues", "manage_prs"].sort()
    );
    expect(names("reviewer")).toEqual(
      ["agent_work", "discover_tools", "insights", "manage_prs"].sort()
    );
    expect(names("orchestrator")).toEqual(
      [
        "agent_manage",
        "agent_work",
        "analytics",
        "discover_tools",
        "insights",
        "manage_issues",
        "manage_prs",
        "manage_sprints",
        "system",
      ].sort()
    );
    expect(names("exec")).toEqual(
      [
        "analytics",
        "discover_tools",
        "insights",
        "manage_milestones",
        "manage_prs",
        "manage_releases",
        "manage_sprints",
        "manage_status_updates",
        "ai_plan",
      ].sort()
    );
    expect(names("pm")).toContain("analytics");
    expect(names("pm")).not.toContain("agent_work");
    expect(names("all")).toHaveLength(compoundToolDefinitions.length);
  });

  it("every preset is a strict subset of all, except all itself", () => {
    for (const preset of TOOL_PRESETS) {
      if (preset === "all") continue;
      expect(names(preset).length, preset).toBeLessThan(names("all").length);
    }
  });
});

describe("tools/list context cost", () => {
  it("keeps the worker preset under 60 KB", () => {
    expect(bytes("worker")).toBeLessThan(WORKER_BUDGET_BYTES);
  });

  it("keeps the whole surface under its budget", () => {
    expect(bytes("all")).toBeLessThan(ALL_BUDGET_BYTES);
  });

  it("keeps the published output schemas under their budget", () => {
    expect(outputBytes("worker")).toBeLessThan(WORKER_OUTPUT_BUDGET_BYTES);
    expect(outputBytes("all")).toBeLessThan(ALL_OUTPUT_BUDGET_BYTES);
  });

  it("states every parameter once in the listing but keeps each action's contract", () => {
    for (const def of compoundToolDefinitions) {
      const full = toJsonSchema(def.schema) as {
        oneOf?: Array<{ required?: string[]; properties: Record<string, unknown> }>;
        properties: Record<string, unknown>;
      };
      const listed = toMcpTool(def).inputSchema as typeof full & { $schema?: string };

      expect(listed.$schema, def.name).toBeUndefined();
      expect(Object.keys(listed.properties).sort(), def.name).toEqual(
        Object.keys(full.properties).sort()
      );
      expect(listed.oneOf?.length, def.name).toBe(full.oneOf?.length);
      full.oneOf?.forEach((variant, i) => {
        const slim = listed.oneOf?.[i];
        expect(slim?.required, `${def.name} #${i}`).toEqual(variant.required);
        expect(Object.keys(slim?.properties ?? {}), `${def.name} #${i}`).toEqual(
          Object.keys(variant.properties)
        );
        // Every parameter the variant accepts is fully described at the top level.
        for (const key of Object.keys(variant.properties)) {
          expect(listed.properties[key], `${def.name}.${key}`).toBeDefined();
        }
      });
    }
  });
});

describe("preset selection", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function freshRegistry() {
    vi.resetModules();
    const mod = await import("../../../../infrastructure/tools/ToolRegistry");
    return mod.ToolRegistry.getInstance();
  }

  it("MCP_TOOL_PRESET is the default listing of the process", async () => {
    vi.stubEnv("MCP_TOOL_PRESET", "reviewer");
    const fresh = await freshRegistry();

    expect(
      fresh
        .getToolsForMCP()
        .map((t) => t.name)
        .sort()
    ).toEqual(["agent_work", "discover_tools", "insights", "manage_prs"]);
  });

  it("combines with MCP_TOOL_GROUPS by intersection, keeping discover_tools", async () => {
    vi.stubEnv("MCP_TOOL_GROUPS", "agents");
    const fresh = await freshRegistry();

    expect(
      fresh
        .getToolsForMCP("worker")
        .map((t) => t.name)
        .sort()
    ).toEqual(["agent_work", "discover_tools"]);
  });

  it("refuses to start with an unknown preset, naming the valid ones", async () => {
    vi.stubEnv("MCP_TOOL_PRESET", "intern");
    vi.resetModules();

    await expect(import("../../../../env")).rejects.toThrow(/worker, reviewer, orchestrator/);
  });
});

describe("discover_tools views", () => {
  type Overview = Record<string, { tool?: string; actions?: string[]; actionDetails?: unknown }>;

  it("overview lists every domain with its tool and actions in under 8 KB", async () => {
    const overview = (await executeDiscoverTools({})) as Overview;

    expect(JSON.stringify(overview).length).toBeLessThan(8_000);
    const toolsListed = Object.values(overview)
      .filter((e) => e.tool)
      .flatMap((e) => (e.tool as string).split(" / "));
    for (const def of compoundToolDefinitions) {
      if (def.name !== "discover_tools") expect(toolsListed).toContain(def.name);
    }
    expect(overview.issues.actions).toContain("create");
    expect(overview.issues.actionDetails).toBeUndefined();
  });

  it("a domain returns every action with effect and parameters", async () => {
    const entry = (await executeDiscoverTools({ domain: "issues" })) as {
      actionDetails: Array<{ action: string; effect: string; required: string[] }>;
    };

    const create = entry.actionDetails.find((d) => d.action === "create");
    expect(create?.effect).toBe("write");
    expect(create?.required.length).toBeGreaterThan(0);
  });

  it("a tool returns only that tool's actions, even inside a multi-tool domain", async () => {
    const entry = (await executeDiscoverTools({ tool: "agent_manage" })) as {
      tool: string;
      actions: string[];
    };
    const work = (await executeDiscoverTools({ tool: "agent_work" })) as { actions: string[] };

    expect(entry.tool).toBe("agent_manage");
    expect(entry.actions).toContain("fleet_budget");
    expect(entry.actions).not.toContain("checkout_task");
    expect(work.actions).toContain("checkout_task");
  });

  it("an action returns its detail, per tool when the name is shared", async () => {
    const found = (await executeDiscoverTools({ action: "checkout_task" })) as {
      matches: Array<{ tool: string; required: string[]; effect: string }>;
    };
    expect(found.matches).toHaveLength(1);
    expect(found.matches[0].tool).toBe("agent_work");

    const scoped = (await executeDiscoverTools({ tool: "manage_issues", action: "get" })) as {
      matches: Array<{ tool: string }>;
    };
    expect(scoped.matches.map((m) => m.tool)).toEqual(["manage_issues"]);
  });

  it("answers an unknown tool or action with the valid names", async () => {
    expect(await executeDiscoverTools({ tool: "nope" })).toMatchObject({
      error: expect.stringContaining("nope"),
      available_tools: expect.arrayContaining(["manage_issues"]),
    });
    expect(await executeDiscoverTools({ domain: "issues", action: "nope" })).toMatchObject({
      available_actions: expect.arrayContaining(["create"]),
    });
  });

  it("every domain of the catalog can be asked for by name", async () => {
    const overview = (await executeDiscoverTools({})) as Overview;
    for (const domain of Object.keys(overview).filter((k) => overview[k].tool)) {
      const entry = (await executeDiscoverTools({
        domain: domain as never,
      })) as { error?: string };
      expect(entry.error, domain).toBeUndefined();
    }
  });
});
