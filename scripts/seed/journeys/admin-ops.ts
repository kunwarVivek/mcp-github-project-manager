import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import { expectToolError, num, str } from "./read-helpers";
import {
  arr,
  checkNextActions,
  entity,
  expectCode,
  listAll,
  listPage,
  parseNextActions,
  rec,
  send,
} from "./support";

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

const DOCTOR_AREAS = [
  "credentials",
  "rate-limit",
  "project-fields",
  "registry",
  "events",
  "storage",
  "ai",
  "policy",
];

const ROLE_PROMPTS = [
  "pm_standup",
  "sprint_planning",
  "exec_status",
  "fleet_triage",
  "review_queue",
];

/**
 * Platform admin: "can I trust the server's own reporting, and do mistakes fail
 * loudly with a way forward?"
 */
export const journey = defineJourney({
  name: "admin-ops",
  role: "admin",
  needsDomains: ["preflight", "project"],
  tiers: ["smoke", "full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    // The audit log is file-backed and survives the run: only this run's records count.
    const runStart = new Date(Date.parse(ctx.manifest.startedAt) - 1_000).toISOString();

    await j.step(
      "Decision: whose identity and budget am I running on - health_check shows it, without secrets",
      async () => {
        const health = await entity(ctx, "system", { action: "health_check" });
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

    await j.step(
      "Decision: is my setup sound - doctor says what is wrong and how to fix it",
      async () => {
        const report = await entity(ctx, "system", { action: "doctor", projectId });
        j.expect(
          ["ok", "degraded", "broken"].includes(String(report.status)),
          `doctor.status should be ok|degraded|broken, got ${String(report.status)}`
        );
        const checks = rec(report.checks, "doctor.checks");
        for (const area of DOCTOR_AREAS) {
          j.expect(
            ["pass", "warn", "fail", "skipped"].includes(String(checks[area])),
            `doctor.checks.${area} should be pass|warn|fail|skipped, got ${String(checks[area])}`
          );
        }
        j.equal(checks.credentials, "pass", "the seed runs with working credentials");
        const findings = arr(report.findings, "doctor.findings").map((f, i) =>
          rec(f, `findings[${i}]`)
        );
        const severityRank = { critical: 0, warning: 1, info: 2 } as const;
        let last = 0;
        for (const finding of findings) {
          const rank = severityRank[String(finding.severity) as keyof typeof severityRank];
          j.expect(
            rank !== undefined,
            `finding ${String(finding.id)} has unknown severity ${String(finding.severity)}`
          );
          j.expect(rank >= last, "findings are listed critical first, then warning, then info");
          last = rank;
          str(finding, "message", `finding ${String(finding.id)}`);
          if (finding.severity !== "info") {
            const fix = rec(finding.fix, `fix of ${String(finding.id)}`);
            j.expect(
              isRecord(fix.nextAction) || isRecord(fix.env) || typeof fix.command === "string",
              `finding ${String(finding.id)} gives no fix (call, env variable or command)`
            );
            if (isRecord(fix.nextAction)) {
              await checkNextActions(
                ctx,
                parseNextActions([fix.nextAction], "fix"),
                `doctor fix ${String(finding.id)}`
              );
            }
          }
        }
        j.expect(
          report.status !== "ok" ||
            !findings.some((f) => f.severity === "critical" || f.severity === "warning"),
          "doctor says ok while it lists a warning or critical finding"
        );
      }
    );

    await j.step(
      "Decision: what will the server refuse - policy shows what is in force",
      async () => {
        const policy = await entity(ctx, "system", { action: "policy" });
        const actions = rec(policy.actions, "policy.actions");
        j.equal(typeof actions.readOnly, "boolean", "policy.actions.readOnly is a boolean");
        j.expect(Array.isArray(actions.deny), "policy.actions.deny is a list");
        const reclaim = rec(rec(policy.stale, "policy.stale").reclaim, "policy.stale.reclaim");
        // The seed starts the server with AGENT_RECLAIM_ENABLED=false so the staged stale-agent
        // steps are not raced: the policy must report that, not the product default.
        j.equal(
          reclaim.enabled,
          false,
          "policy reports the auto-reclaim sweep as configured (off)"
        );
        j.expect(num(reclaim, "afterMinutes", "reclaim") > 0, "policy names the reclaim threshold");
        j.equal(rec(policy.audit, "policy.audit").enabled, true, "the mutation audit log is on");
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
      "Decision: protection is unavailable on this plan - a typed refusal, not a crash",
      async () => {
        const reply = await send(ctx, "manage_branches", {
          action: "get_protection",
          branch: "main",
        });
        if (!reply.isError) {
          const rules = rec(rec(reply.body, "outcome").data, "protection");
          j.equal(typeof rules.protected, "boolean", "get_protection reports {protected: boolean}");
          return;
        }
        const refused = expectCodeOneOf(reply.code, ["PLAN_REQUIRED", "NOT_FOUND"], reply.message);
        if (refused === "PLAN_REQUIRED") {
          j.expect(
            /upgrade|plan|public/i.test(reply.message),
            `PLAN_REQUIRED must say what to do (upgrade or make the repository public): ${reply.message.slice(0, 300)}`
          );
        }
      }
    );

    await j.step("Decision: a malformed call - the missing parameter is named", async () => {
      const error = await expectToolError(ctx, "manage_milestones", { action: "get_metrics" });
      j.expect(
        error.code !== "transport",
        `a validation failure must be an isError result, got transport error: ${error.message.slice(0, 200)}`
      );
      j.equal(
        error.code,
        "InvalidArguments",
        "a malformed call has the stable code InvalidArguments"
      );
      j.expect(
        error.message.includes("milestoneId") && error.message.includes("get_metrics"),
        `error should name milestoneId and the action, got: ${error.message.slice(0, 300)}`
      );
    });

    await j.step(
      "Strict inputs: an unknown parameter is refused, naming the parameters the action takes",
      async () => {
        const error = await expectToolError(ctx, "manage_milestones", {
          action: "list",
          perPage: 5,
        });
        j.equal(
          error.code,
          "InvalidArguments",
          "an unknown parameter is an InvalidArguments refusal"
        );
        j.expect(
          error.message.includes("'perPage'"),
          `the refusal must name the unknown parameter: ${error.message.slice(0, 300)}`
        );
        for (const valid of ["limit", "cursor", "view"]) {
          j.expect(
            error.message.includes(valid),
            `the refusal must list the valid parameter ${valid}: ${error.message.slice(0, 300)}`
          );
        }
        const count = await send(ctx, "manage_labels", { action: "list", limit: 0 });
        j.expect(
          count.isError && count.code === "InvalidArguments",
          "an out-of-range limit is refused instead of silently clamped"
        );
      }
    );

    await j.step("Paging: walking a list to its end never repeats or drops an item", async () => {
      // The scratch repository accumulates run labels; a small page must still finish within the walk cap.
      const small = await listAll(
        ctx,
        "manage_labels",
        { action: "list", limit: 5 },
        { maxPages: 100 }
      );
      const big = await listAll(ctx, "manage_labels", { action: "list", limit: 100 });
      j.expect(
        small.pages >= 2,
        `${big.items.length} labels at 5 per page must take more than one page`
      );
      const names = (items: Json[]) => items.map((i) => String(i.name)).sort();
      j.equal(
        names(small.items),
        names(big.items),
        "a 5-per-page walk returns the same labels as one big page"
      );
      const first = listPage(
        (await ctx.client.call("manage_labels", { action: "list", limit: 5 })).data,
        "labels page"
      );
      j.expect(first.hasMore && first.nextCursor !== undefined, "a partial page offers its cursor");
      j.equal(first.items.length, 5, "the page holds exactly `limit` items");
    });

    await j.step(
      "Audit: this run's mutations are findable, and a refused one is recorded as an error",
      async () => {
        const created = await listAll(ctx, "system", {
          action: "audit_query",
          tool: "manage_project",
          toolAction: "create",
          outcome: "success",
          since: runStart,
          limit: 50,
          view: "detail",
        });
        j.expect(
          created.items.some((r) => JSON.stringify(r.args).includes(ctx.runId)),
          `no audit record of this run's manage_project/create among ${created.items.length}`
        );
        for (const record of created.items) {
          j.expect(
            !SECRET_PATTERNS.some((p) => p.test(JSON.stringify(record))),
            "an audit record carries a secret-shaped value"
          );
        }

        // A mutation that is refused (no field to change) changes nothing but is still on the record.
        const refused = expectCode(
          await send(ctx, "manage_issues", { action: "update", issueId: "1" }),
          "NOTHING_TO_UPDATE"
        );
        j.expect(refused.message.length > 0, "the refusal explains itself");
        const errors = await listAll(ctx, "system", {
          action: "audit_query",
          tool: "manage_issues",
          toolAction: "update",
          outcome: "error",
          since: runStart,
          limit: 50,
        });
        j.expect(
          errors.items.some((r) => String(r.error ?? "").includes("NOTHING_TO_UPDATE")),
          `the refused update is not in the audit log with its code (${errors.items.length} error records)`
        );
      }
    );

    await j.step(
      "Events: the server's own mutations are on the stream as CloudEvents",
      async () => {
        const first = listPage(
          (
            await ctx.client.call("manage_events", {
              action: "get_recent",
              kind: "mutation.completed",
              limit: 5,
              view: "detail",
            })
          ).data,
          "events page 1"
        );
        j.expect(
          first.items.length > 0,
          "no mutation.completed event although this run mutated GitHub"
        );
        for (const event of first.items) {
          j.equal(event.specversion, "1.0", "event is a CloudEvents 1.0 envelope");
          str(event, "id", "event");
          str(event, "type", "event");
          str(event, "time", "event");
          j.expect(isRecord(event.data), "event carries data");
        }
        if (first.nextCursor !== undefined) {
          const second = listPage(
            (
              await ctx.client.call("manage_events", {
                action: "get_recent",
                kind: "mutation.completed",
                limit: 5,
                view: "detail",
                cursor: first.nextCursor,
              })
            ).data,
            "events page 2"
          );
          const seen = new Set(first.items.map((e) => e.id));
          j.expect(
            second.items.every((e) => !seen.has(e.id)),
            "the second page of events repeats an event of the first"
          );
        }
        // The event history is long (every earlier domain mutated): make one mutation now and
        // find it at the head of the stream, announced with its tool and action.
        const probe = `events-probe-${ctx.runId}`;
        await ctx.client.call("manage_labels", {
          action: "create",
          name: probe,
          color: "ededed",
          description: "Seed events probe",
        });
        ctx.manifest.record({ domain: "journey:admin-ops", kind: "label", id: probe });
        const recent = listPage(
          (
            await ctx.client.call("manage_events", {
              action: "get_recent",
              kind: "mutation.completed",
              limit: 20,
              view: "detail",
            })
          ).data,
          "events head"
        );
        const announced = recent.items.some((e) => {
          const data = isRecord(e.data) ? e.data : {};
          const resource = isRecord(data.resource) ? data.resource : {};
          return (
            resource.tool === "manage_labels" &&
            resource.action === "create" &&
            Date.parse(String(e.time)) >= Date.parse(runStart)
          );
        });
        j.expect(
          announced,
          "the label just created is not announced as a mutation.completed event at the head of the stream"
        );
      }
    );

    await j.step(
      "Protocol: the five role prompts are offered and name the exact calls",
      async () => {
        const { prompts } = await ctx.client.mcp.listPrompts();
        const names = prompts.map((p) => p.name);
        for (const name of ROLE_PROMPTS) {
          j.expect(
            names.includes(name),
            `prompt ${name} is not listed (listed: ${names.join(", ")})`
          );
        }
        const got = await ctx.client.mcp.getPrompt({
          name: "pm_standup",
          arguments: { projectId },
        });
        const text = got.messages
          .map((m) => (m.content.type === "text" ? m.content.text : ""))
          .join("\n");
        j.expect(
          text.includes("insights") && text.includes('"role":"pm"') && text.includes(projectId),
          `pm_standup must tell the agent the exact insights call for this project: ${text.slice(0, 300)}`
        );
      }
    );

    await j.step(
      "Protocol: the attention digest is a readable resource once a project is configured",
      async () => {
        const { resourceTemplates } = await ctx.client.mcp.listResourceTemplates();
        j.expect(
          resourceTemplates.some((t) => t.uriTemplate === "github://attention/{role}"),
          `github://attention/{role} is not listed (${resourceTemplates.map((t) => t.uriTemplate).join(", ")})`
        );
        // Without PROJECT_ID the resource says exactly what to set.
        const unconfigured = await ctx.client.mcp
          .readResource({ uri: "github://attention/pm" })
          .then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error.message : String(error))
          );
        j.expect(
          unconfigured?.includes("PROJECT_ID") === true,
          `an unconfigured digest must name PROJECT_ID, got: ${String(unconfigured).slice(0, 200)}`
        );

        // A server configured with the seed project serves the same digest the tool does.
        const configured = await ctx.client.sibling({ PROJECT_ID: projectId });
        try {
          const read = await configured.mcp.readResource({ uri: "github://attention/pm" });
          const content = read.contents[0];
          j.expect(
            content !== undefined && "text" in content,
            "the resource returned no text content"
          );
          if (content === undefined || !("text" in content)) return;
          const digest = rec(JSON.parse(content.text), "attention digest");
          j.equal(digest.role, "pm", "the digest is for the requested role");
          const items = arr(digest.items, "digest.items").map((i, n) =>
            rec(i, `digest.items[${n}]`)
          );
          for (const item of items) {
            str(item, "id", "insight");
            j.expect(
              arr(item.next, "insight.next").length >= 1,
              `insight ${String(item.id)} offers no next call`
            );
          }
          const viaTool = rec(
            (await configured.call("insights", { action: "list", role: "pm" })).data,
            "insights list"
          );
          j.equal(viaTool.role, "pm", "insights list answers for the same role");
          j.equal(
            arr(viaTool.items, "items").length > 0,
            items.length > 0,
            "the resource and the tool agree on whether the PM has anything to look at"
          );
        } finally {
          await configured.close().catch(() => undefined);
        }
      }
    );

    await j.step("Decision: is the server still healthy after the bad calls", async () => {
      const health = await entity(ctx, "system", { action: "health_check" });
      const github = rec(rec(health.services, "services").github, "services.github");
      j.equal(github.connected, true, "github.connected after negative probes");
    });
  },
});

function expectCodeOneOf(code: string | undefined, allowed: string[], message: string): string {
  if (code === undefined || !allowed.includes(code)) {
    throw new Error(
      `expected a refusal ${allowed.join("|")}, got [${String(code)}] ${message.slice(0, 300)}`
    );
  }
  return code;
}
