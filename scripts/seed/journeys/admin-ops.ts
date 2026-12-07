import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { expectToolError, num, rec, str } from "./read-helpers";

const SECRET_PATTERNS: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /Bearer\s+[A-Za-z0-9._-]{16,}/i,
  /sk-[A-Za-z0-9_-]{20,}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const MILESTONE_ACTIONS = [
  "create",
  "list",
  "update",
  "delete",
  "get_metrics",
  "get_overdue",
  "get_upcoming",
];

/**
 * Platform admin: "can I trust the server's own reporting, and do mistakes fail
 * loudly with a way forward?"
 */
export const journey = defineJourney({
  name: "admin-ops",
  role: "admin",
  needsDomains: ["preflight"],
  tiers: ["smoke", "full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    await j.step(
      "Decision: whose identity and budget am I running on - health_check shows it, without secrets",
      async () => {
        const { data } = await ctx.client.call("system", { action: "health_check" });
        const health = rec(data, "health");
        j.expect(
          health.status === "healthy" || health.status === "degraded",
          `health.status should be healthy|degraded, got ${String(health.status)}`
        );
        const github = rec(rec(health.services, "services").github, "services.github");
        j.equal(github.connected, true, "github.connected");
        const auth = rec(github.authentication, "github.authentication (credential tier)");
        j.expect(
          ["app-installation", "token", "oauth-user"].includes(String(auth.mode)),
          `credential mode "${String(auth.mode)}" is not a known tier`
        );
        str(auth, "source", "authentication");
        str(github, "viewer", "github");
        const limits = rec(github.rateLimits, "github.rateLimits");
        for (const bucket of ["core", "graphql"] as const) {
          const b = rec(limits[bucket], `rateLimits.${bucket}`);
          const limit = num(b, "limit", bucket);
          const remaining = num(b, "remaining", bucket);
          j.expect(
            limit > 0 && remaining >= 0 && remaining <= limit,
            `${bucket} rate limit ${remaining}/${limit} is not coherent`
          );
        }
        const text = JSON.stringify(health);
        for (const pattern of SECRET_PATTERNS) {
          j.expect(!pattern.test(text), `health_check output matches secret pattern ${pattern}`);
        }
      }
    );

    await j.step("Decision: what can I call - an invalid action lists the valid ones", async () => {
      const error = await expectToolError(ctx, "manage_milestones", { action: "frobnicate" });
      const named = MILESTONE_ACTIONS.filter((a) => error.message.includes(a));
      j.expect(
        named.length >= 3,
        `error should list the valid actions, named ${named.length} (${error.message.slice(0, 300)})`
      );
    });

    await j.step(
      "Decision: a stale integration - a legacy tool name points to its replacement",
      async () => {
        const error = await expectToolError(ctx, "list_projects", {});
        j.expect(
          error.message.includes("manage_project") && /\blist\b/.test(error.message),
          `legacy tool error must name manage_project + action list, got: ${error.message.slice(0, 300)}`
        );
      }
    );

    await j.step(
      "Decision: protection is unavailable on this plan - a typed 403, not a crash",
      async () => {
        const error = await expectToolError(ctx, "manage_branches", {
          action: "get_protection",
          branch: "main",
        });
        j.equal(
          error.code,
          "-31004",
          `branch protection on a private free-plan repo should map to GITHUB_FORBIDDEN (got ${error.code}: ${error.message.slice(0, 200)})`
        );
        j.expect(
          /denied|permission|upgrade/i.test(error.message),
          `403 message is not actionable: ${error.message.slice(0, 300)}`
        );
      }
    );

    await j.step("Decision: a malformed call - the missing parameter is named", async () => {
      const error = await expectToolError(ctx, "manage_milestones", { action: "get_metrics" });
      j.expect(
        error.code !== "transport",
        `a validation failure must be an isError result, got transport error: ${error.message.slice(0, 200)}`
      );
      j.expect(
        error.message.includes("milestoneId") && error.message.includes("get_metrics"),
        `error should name milestoneId and the action, got: ${error.message.slice(0, 300)}`
      );
    });

    await j.step("Decision: is the server still healthy after the bad calls", async () => {
      const { data } = await ctx.client.call("system", { action: "health_check" });
      const github = rec(rec(rec(data, "health").services, "services").github, "services.github");
      j.equal(github.connected, true, "github.connected after negative probes");
    });
  },
});
