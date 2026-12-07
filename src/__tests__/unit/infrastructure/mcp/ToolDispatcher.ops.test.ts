import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ActionPolicy } from "../../../../domain/policy";
import type { RateLimitReading } from "../../../../infrastructure/github/RateLimitManager";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import {
  type AuditSink,
  createMutationAuditLog,
  type MutationAuditRecord,
} from "../../../../infrastructure/observability/MutationAuditLog";
import type { ToolDefinition } from "../../../../infrastructure/tools/ToolValidator";
import { parseActionPolicy } from "../../../../services/ops/action-policy";
import { partialFake } from "../../../helpers/aiFakes";

const logger = partialFake<ILogger>({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const compound: Partial<ToolDefinition<unknown>> = {
  name: "manage_issues",
  description: "t",
  schema: z.object({ action: z.string(), agentId: z.string().optional() }),
  annotations: { readOnlyHint: false, destructiveHint: true },
  // Every real compound tool declares the effect of each action (defineAction).
  actionEffects: {
    get: "read",
    list: "read",
    search: "read",
    get_budget: "read",
    validate_work_product: "read",
    create: "write",
    update_issue: "write",
    add_comment: "write",
    delete: "destructive",
    remove_sub_issue: "destructive",
    merge: "destructive",
  },
};

function setup(options: {
  policy?: ActionPolicy;
  rate?: () => RateLimitReading | undefined;
  execute?: () => Promise<unknown>;
  tokenIdentity?: () => string | undefined;
}) {
  const records: MutationAuditRecord[] = [];
  const sink: AuditSink = {
    append: (r) => void records.push(r),
    flush: async () => undefined,
    close: async () => undefined,
  };
  const execute = vi.fn(options.execute ?? (async () => ({ ok: true })));
  const dispatcher = new ToolDispatcher({
    registry: {
      getTool: ((name: string) => (name === "manage_issues" ? compound : undefined)) as never,
      execute,
    },
    budget: () => partialFake({}),
    audit: createMutationAuditLog({ enabled: true, path: "unused" }, sink),
    logger,
    policy: () => options.policy ?? { readOnly: false, deny: [] },
    rateLimit: options.rate ?? (() => undefined),
    tokenIdentity: options.tokenIdentity,
  });
  return { dispatcher, execute, records };
}

describe("read-only mode", () => {
  const readOnly = parseActionPolicy(true, "");

  it.each(["create", "update_issue", "add_comment", "delete", "remove_sub_issue", "merge"])(
    "refuses the write/destructive action %s without executing it",
    async (action) => {
      const { dispatcher, execute } = setup({ policy: readOnly });
      const result = await dispatcher.dispatch("manage_issues", { action });
      expect(result.isError).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(result._meta?.error).toMatchObject({
        code: "PolicyDenied",
        policy: "read-only",
        action,
      });
      expect(JSON.stringify(result.content)).toContain("MCP_READ_ONLY");
    }
  );

  it.each(["get", "list", "search", "get_budget", "validate_work_product"])(
    "allows the read action %s",
    async (action) => {
      const { dispatcher, execute } = setup({ policy: readOnly });
      const result = await dispatcher.dispatch("manage_issues", { action });
      expect(result.isError).toBeUndefined();
      expect(execute).toHaveBeenCalledOnce();
    }
  );

  it("refuses an action the tool never declared an effect for, instead of guessing it is a read", async () => {
    const { dispatcher, execute } = setup({ policy: readOnly });
    const result = await dispatcher.dispatch("manage_issues", { action: "get_everything" });
    expect(result.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("audits the refused write attempt as an error with its actor", async () => {
    const { dispatcher, records } = setup({ policy: readOnly });
    await dispatcher.dispatch("manage_issues", { action: "delete", agentId: "worker-1" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ actor: "worker-1", action: "delete", outcome: "error" });
    expect(records[0].error).toContain("PolicyDenied");
  });
});

describe("action deny-list", () => {
  const policy = parseActionPolicy(false, " manage_issues.delete , manage_releases.* ");

  it("refuses exactly the named action and names the rule to remove", async () => {
    const { dispatcher, execute } = setup({ policy });
    const denied = await dispatcher.dispatch("manage_issues", { action: "delete" });
    expect(denied.isError).toBe(true);
    expect(denied._meta?.error).toMatchObject({
      policy: "deny-list",
      rule: "manage_issues.delete",
    });
    expect(JSON.stringify(denied.content)).toContain('Remove \\"manage_issues.delete\\"');
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not block sibling actions or prefix look-alikes", async () => {
    const { dispatcher, execute } = setup({ policy });
    expect(
      (await dispatcher.dispatch("manage_issues", { action: "update" })).isError
    ).toBeUndefined();
    expect(
      (await dispatcher.dispatch("manage_issues", { action: "delete_comment" })).isError
    ).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects a malformed deny entry at configuration time instead of ignoring it", () => {
    expect(() => parseActionPolicy(false, "manage_issues")).toThrow(/MCP_DENY_ACTIONS/);
  });
});

describe("_meta.rateLimit", () => {
  const reading = (remaining: number): RateLimitReading => ({
    resource: "graphql",
    remaining,
    limit: 5000,
    resetAt: "2026-12-07T10:00:00.000Z",
  });

  it("is attached to a successful response with the call's cost", async () => {
    let current = reading(4000);
    const { dispatcher } = setup({
      rate: () => current,
      execute: async () => {
        current = reading(3990);
        return { ok: true };
      },
    });
    const result = await dispatcher.dispatch("manage_issues", { action: "get" });
    expect(result._meta?.rateLimit).toEqual({
      resource: "graphql",
      remaining: 3990,
      limit: 5000,
      resetAt: "2026-12-07T10:00:00.000Z",
      cost: 10,
    });
  });

  it("is attached to an error response too, and to a policy refusal", async () => {
    const failing = setup({
      rate: () => reading(100),
      execute: async () => {
        throw new Error("boom");
      },
    });
    const failed = await failing.dispatcher.dispatch("manage_issues", { action: "get" });
    expect(failed.isError).toBe(true);
    expect(failed._meta?.rateLimit).toMatchObject({ remaining: 100, limit: 5000 });

    const denied = await setup({
      rate: () => reading(7),
      policy: parseActionPolicy(true, ""),
    }).dispatcher.dispatch("manage_issues", { action: "create" });
    expect(denied._meta?.rateLimit).toMatchObject({ remaining: 7 });
  });

  it("is omitted before any GitHub call has been observed", async () => {
    const { dispatcher } = setup({});
    const result = await dispatcher.dispatch("manage_issues", { action: "get" });
    expect(result._meta).not.toHaveProperty("rateLimit");
  });
});

describe("audit actor", () => {
  it("records the agent id, else the token identity, else 'token'", async () => {
    const withIdentity = setup({ tokenIdentity: () => "octocat" });
    await withIdentity.dispatcher.dispatch("manage_issues", {
      action: "create",
      agentId: "agent-9",
    });
    await withIdentity.dispatcher.dispatch("manage_issues", { action: "create" });
    expect(withIdentity.records.map((r) => r.actor)).toEqual(["agent-9", "octocat"]);

    const anonymous = setup({});
    await anonymous.dispatcher.dispatch("manage_issues", { action: "create" });
    expect(anonymous.records[0].actor).toBe("token");
  });
});
