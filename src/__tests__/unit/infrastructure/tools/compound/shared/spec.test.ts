import { describe, expect, it } from "vitest";
import { z } from "zod";
import { actionDenialReason } from "../../../../../../domain/policy";
import { toMcpTool } from "../../../../../../infrastructure/tools/compound/compound-tool-definitions";
import { nextAction } from "../../../../../../infrastructure/tools/compound/shared/contract";
import {
  defineAction,
  defineSpecTool,
  describeActions,
  effectOf,
  explainInvalidCall,
  specToolDefinition,
} from "../../../../../../infrastructure/tools/compound/shared/spec";
import { aiGenerateTool } from "../../../../../../infrastructure/tools/compound/tools/ai_generate/schema";
import { executeDiscoverTools } from "../../../../../../infrastructure/tools/compound/tools/discover_tools/executor";
import { manageLabelsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { ToolValidator } from "../../../../../../infrastructure/tools/ToolValidator";
import {
  classifyActionEffect,
  parseActionPolicy,
} from "../../../../../../services/ops/action-policy";

const labelsDefinition = specToolDefinition(manageLabelsTool, {
  title: "Manage Labels",
  description: "d",
  group: "core",
});

describe("effects come from the action specs", () => {
  it("classifies manage_labels actions by their declared effect", () => {
    expect(effectOf(manageLabelsTool, "list")).toBe("read");
    expect(effectOf(manageLabelsTool, "create")).toBe("write");
    expect(classifyActionEffect(labelsDefinition, "list")).toBe("read");
    expect(classifyActionEffect(labelsDefinition, "create")).toBe("write");
  });

  it("treats an action the specs do not declare as a write", () => {
    expect(classifyActionEffect(labelsDefinition, "get_everything")).toBe("write");
    expect(classifyActionEffect(labelsDefinition, undefined)).toBe("write");
  });

  it("makes read-only mode refuse manage_labels.create and allow manage_labels.list", () => {
    const policy = parseActionPolicy(true, "");
    const create = classifyActionEffect(labelsDefinition, "create");
    const list = classifyActionEffect(labelsDefinition, "list");

    expect(actionDenialReason(policy, "manage_labels", "create", create)).toBeDefined();
    expect(actionDenialReason(policy, "manage_labels", "list", list)).toBeUndefined();
  });

  it("does not let a read-sounding name override a declared write (no name heuristic)", () => {
    const tool = defineSpecTool("t", [
      defineAction({
        name: "get_or_create",
        effect: "write",
        summary: "Return the thing, creating it when missing",
        input: z.strictObject({}),
        output: z.object({}),
      }),
    ] as const);
    const definition = specToolDefinition(tool, { title: "T", description: "d", group: "core" });

    expect(classifyActionEffect(definition, "get_or_create")).toBe("write");
    expect(definition.annotations?.readOnlyHint).toBe(false);
  });
});

describe("discover_tools catalog for a spec tool", () => {
  it("equals what the specs declare: actions, effects, summaries, required/optional parameters", async () => {
    const entry = (await executeDiscoverTools({ domain: "labels" })) as {
      tool: string;
      actions: string[];
      actionDetails: ReturnType<typeof describeActions>;
    };

    expect(entry.tool).toBe("manage_labels");
    expect(entry.actions).toEqual(["list", "create"]);
    expect(entry.actionDetails).toEqual(describeActions(manageLabelsTool));
    const create = entry.actionDetails.find((a) => a.action === "create");
    expect(create).toMatchObject({ effect: "write", required: ["name"] });
    expect(create?.optional).toEqual(["color", "description", "owner", "repo"]);
    const list = entry.actionDetails.find((a) => a.action === "list");
    expect(list?.required).toEqual([]);
    expect(list?.optional).toEqual(["owner", "repo", "limit", "cursor", "view"]);
  });

  it("is searchable by what an action does", async () => {
    const found = (await executeDiscoverTools({ query: "one page at a time" })) as Record<
      string,
      unknown
    >;
    expect(Object.keys(found)).toContain("labels");
  });
});

describe("published schema of a spec tool", () => {
  it("lists every action with its own required parameters", () => {
    const listing = toMcpTool(labelsDefinition);
    const schema = listing.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      oneOf: Array<{
        properties: { action: { const: string } };
        required: string[];
        additionalProperties?: boolean;
      }>;
    };

    expect(schema.properties.action.enum).toEqual(["list", "create"]);
    const create = schema.oneOf.find((v) => v.properties.action.const === "create");
    expect(create?.required).toEqual(expect.arrayContaining(["action", "name"]));
    expect(create?.additionalProperties).toBe(false);
  });
});

describe("explainInvalidCall", () => {
  it("names an unknown parameter and lists the valid ones of that action", () => {
    const text = explainInvalidCall(manageLabelsTool, { action: "list", per_page: 5 });
    expect(text).toContain("'per_page'");
    expect(text).toContain("manage_labels.list");
    expect(text).toContain("limit, cursor, view");
  });

  it("names a missing required parameter", () => {
    expect(explainInvalidCall(manageLabelsTool, { action: "create" })).toContain(
      "Missing required parameter 'name'"
    );
  });

  it("names a mistyped parameter with the expected type", () => {
    const text = explainInvalidCall(manageLabelsTool, { action: "list", limit: "ten" });
    expect(text).toContain("'limit' must be number, received string");
  });

  it("accepts a valid call", () => {
    expect(explainInvalidCall(manageLabelsTool, { action: "list", limit: 10 })).toBeUndefined();
  });
});

describe("argument coercion on a spec tool", () => {
  it("still turns string numbers into numbers for the selected action (direct dispatch)", () => {
    const args = ToolValidator.validate(
      "manage_labels",
      { action: "list", limit: "25" },
      manageLabelsTool.schema
    );

    expect(args).toMatchObject({ action: "list", limit: 25, view: "summary" });
  });
});

describe("defineAction conventions", () => {
  it("rejects an input that declares `action` or is not strict", () => {
    expect(() =>
      defineAction({
        name: "x",
        effect: "read",
        summary: "s",
        input: z.strictObject({ action: z.string() }),
      })
    ).toThrow(/action/);
    expect(() =>
      defineAction({ name: "x", effect: "read", summary: "s", input: z.object({}) })
    ).toThrow(/strictObject/);
  });
});

describe("next-action effects match what read-only policy enforces", () => {
  it("never advertises a call as read when read-only mode refuses it (dryRun included)", () => {
    const next = nextAction(
      aiGenerateTool,
      {
        action: "materialize_tasks",
        projectId: "PVT_x",
        prdContent: "x".repeat(120),
        tasks: [{ title: "t", description: "d" }],
        dryRun: true,
      },
      "preview"
    );
    const policy = parseActionPolicy(true, "");
    const action = String(next.args.action);
    // What the dispatcher enforces is the declared effect.
    const enforced = effectOf(aiGenerateTool, action) ?? "write";
    const refused = actionDenialReason(policy, next.tool, action, enforced) !== undefined;
    if (refused) expect(next.effect).not.toBe("read");
    expect(next.effect).toBe(enforced);
  });
});
