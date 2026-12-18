import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiServerEnv } from "../runtime/ai-mode";
import type { Json, SeedClient } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { need } from "../state";
import { arr, entity, expectRefusal, int, rec, send, str } from "./support";
import { isoMs } from "./support-briefs";
import { startHttpSibling } from "./surfaces";

const JOURNEY = "ops-readiness";

const CAPABILITIES = [
  "worker_loop",
  "review_gate",
  "ai_planning",
  "events",
  "dashboard",
  "remote_mcp",
];
const STATUS_RANK: Record<string, number> = { unavailable: 0, degraded: 1, ready: 2 };

/** A server with none of the optional surfaces switched on and no default project. */
const BARE_ENV: Record<string, string> = {
  PROJECT_ID: "",
  DASHBOARD_ENABLED: "false",
  MCP_HTTP_ENABLED: "false",
  SSE_ENABLED: "false",
  WEBHOOK_SECRET: "",
  EVENTS_AUTH_TOKEN: "",
  MCP_READ_ONLY: "false",
  MCP_DENY_ACTIONS: "",
};

interface Cap {
  capability: string;
  status: string;
  findingIds: string[];
  fix?: string;
}

function capabilitiesOf(readiness: Json, what: string): Map<string, Cap> {
  const rows = arr(readiness.capabilities, `${what}.capabilities`).map((c, i) => {
    const row = rec(c, `${what}.capabilities[${i}]`);
    return {
      capability: str(row.capability, "capability"),
      status: str(row.status, "status"),
      findingIds: arr(row.findingIds, "findingIds").map(String),
      ...(typeof row.fix === "string" ? { fix: row.fix } : {}),
    };
  });
  return new Map(rows.map((r) => [r.capability, r]));
}

/** Shape rules of every readiness answer: six capabilities once, worst first, ready ones carry nothing. */
function expectReadinessShape(j: JourneyRunner, readiness: Json, what: string): Map<string, Cap> {
  const rows = arr(readiness.capabilities, `${what}.capabilities`).map((c) => rec(c, "capability"));
  j.equal(
    rows.map((r) => String(r.capability)).sort(),
    [...CAPABILITIES].sort(),
    `${what}: the six capabilities, once each`
  );
  const ranks = rows.map((r) => STATUS_RANK[String(r.status)] ?? -1);
  j.expect(!ranks.includes(-1), `${what}: every status is ready, degraded or unavailable`);
  j.equal(
    ranks,
    [...ranks].sort((a, b) => a - b),
    `${what}: what is broken comes first`
  );
  const caps = capabilitiesOf(readiness, what);
  for (const cap of caps.values()) {
    if (cap.status === "ready") {
      j.equal(
        cap.findingIds.length,
        0,
        `${what}: ${cap.capability} is ready and carries no finding`
      );
      j.expect(cap.fix === undefined, `${what}: ${cap.capability} is ready and needs no fix`);
    }
  }
  return caps;
}

function cap(caps: Map<string, Cap>, name: string): Cap {
  const found = caps.get(name);
  if (!found) throw new Error(`no capability ${name}`);
  return found;
}

function count(rows: unknown, key: string, what: string): number {
  const row = arr(rows, what)
    .map((r) => rec(r, `${what} row`))
    .find((r) => r.key === key);
  return row === undefined ? 0 : int(row.count, `${what}.${key}.count`);
}

/**
 * Role: platform operator. Before switching an agent fleet on, "what works, what does not and how
 * do I fix it" - without reading a doctor report line by line - and afterwards "who did what and
 * what was refused".
 *
 * Servers with a known configuration answer for themselves: one with nothing switched on, one
 * with every surface on, one read-only. The same readiness comes out of the MCP tool and the
 * `doctor` command line. The audit summary is checked against calls the journey made.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["preflight", "project"],
  tiers: ["smoke", "full"],
  estimatePoints: 80,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const mvp = need(ctx.shared, "milestones.mvp");
    const aiAvailable = need(ctx.shared, "preflight.aiAvailable");
    const dirs: string[] = [];
    const closers: Array<() => Promise<void>> = [];
    const scratch = (prefix: string): string => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    };
    const siblingEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
      CACHE_DIRECTORY: scratch("seed-ops-cache-"),
      AUDIT_LOG_PATH: join(scratch("seed-ops-audit-"), "mutations.jsonl"),
      ...extra,
    });
    const sibling = async (extra: Record<string, string>): Promise<SeedClient> => {
      const client = await ctx.client.sibling(siblingEnv(extra));
      closers.push(() => client.close());
      return client;
    };

    try {
      await j.step(
        "Decision: what works on a server with nothing switched on - each missing capability is unavailable and names the setting that turns it on",
        async () => {
          const server = await sibling(BARE_ENV);
          const readiness = await entity({ ...ctx, client: server }, "system", {
            action: "setup_readiness",
          });
          const caps = expectReadinessShape(j, readiness, "bare server");
          const named = (name: string, setting: RegExp) => {
            const c = cap(caps, name);
            j.equal(c.status, "unavailable", `${name} is switched off, so unavailable`);
            j.expect(c.fix !== undefined && c.fix !== "", `${name} comes with a fix`);
            j.expect(
              setting.test(c.fix ?? "") || c.findingIds.length > 0,
              `${name}: the fix names the setting (${setting}) or points at a finding: ${String(c.fix)}`
            );
          };
          named("events", /SSE_ENABLED|WEBHOOK_SECRET/);
          named("dashboard", /DASHBOARD_ENABLED/);
          named("remote_mcp", /MCP_HTTP_ENABLED/);
          const worker = cap(caps, "worker_loop");
          j.expect(worker.status !== "ready", "no default project: the worker loop is not ready");
          j.expect(
            /PROJECT_ID/.test(worker.fix ?? "") || worker.findingIds.length > 0,
            `the worker loop says to set PROJECT_ID: ${String(worker.fix)}`
          );
          const ai = cap(caps, "ai_planning");
          if (!aiAvailable) {
            j.equal(ai.status, "unavailable", "no AI provider: AI planning is unavailable");
            // `ai.sampling-unsupported` when the MCP-sampling fallback is registered but the client lacks sampling.
            j.expect(
              ai.findingIds.some(
                (id) => id === "ai.unavailable" || id === "ai.sampling-unsupported"
              ),
              `and the finding says why: ${JSON.stringify(ai.findingIds)}`
            );
            j.expect(ai.fix !== undefined && ai.fix !== "", "with a fix");
          }
        }
      );

      await j.step(
        "Decision: what works with every surface on - events, dashboard, remote MCP, the worker loop and the review gate are ready",
        async () => {
          const token = randomBytes(16).toString("hex");
          const started = await startHttpSibling(ctx, {
            PROJECT_ID: projectId,
            DASHBOARD_ENABLED: "true",
            MCP_HTTP_ENABLED: "true",
            EVENTS_AUTH_TOKEN: token,
            WEBHOOK_SECRET: randomBytes(16).toString("hex"),
            ...siblingEnv(),
          });
          closers.push(() => started.client.close());
          const readiness = await entity({ ...ctx, client: started.client }, "system", {
            action: "setup_readiness",
          });
          const caps = expectReadinessShape(j, readiness, "configured server");
          const uiBuilt = existsSync(join(process.cwd(), "build", "ui", "index.html"));
          for (const name of ["worker_loop", "review_gate", "events", "remote_mcp"]) {
            const c = cap(caps, name);
            j.equal(c.status, "ready", `${name} is ready: ${JSON.stringify(c)}`);
          }
          if (uiBuilt) {
            j.equal(
              cap(caps, "dashboard").status,
              "ready",
              "the dashboard is ready when its UI is built"
            );
          } else {
            const d = cap(caps, "dashboard");
            j.equal(d.status, "unavailable", "an unbuilt UI makes the dashboard unavailable");
            j.expect(/build/i.test(d.fix ?? ""), `and the fix says to build it: ${String(d.fix)}`);
          }
        }
      );

      await j.step(
        "Decision: what works when writes are denied - the worker loop and review gate are unavailable and the fix is the setting",
        async () => {
          const server = await sibling({
            ...BARE_ENV,
            MCP_READ_ONLY: "true",
            PROJECT_ID: projectId,
          });
          const sctx = { ...ctx, client: server };
          const readiness = await entity(sctx, "system", { action: "setup_readiness" });
          const caps = expectReadinessShape(j, readiness, "read-only server");
          for (const name of ["worker_loop", "review_gate"]) {
            const c = cap(caps, name);
            j.equal(c.status, "unavailable", `${name}: no write can happen in read-only mode`);
            j.expect(
              c.findingIds.includes("policy.read-only"),
              `${name}: the finding is policy.read-only: ${JSON.stringify(c.findingIds)}`
            );
            j.expect(
              /MCP_READ_ONLY/.test(c.fix ?? ""),
              `${name}: the fix names MCP_READ_ONLY: ${String(c.fix)}`
            );
          }
          const doctor = await entity(sctx, "system", { action: "doctor", projectId });
          const finding = arr(doctor.findings, "findings")
            .map((f) => rec(f, "finding"))
            .find((f) => f.id === "policy.read-only");
          j.expect(finding !== undefined, "doctor reports read-only mode");
          const fix = rec(finding?.fix, "fix");
          j.equal(
            rec(fix.env, "fix.env").name,
            "MCP_READ_ONLY",
            "doctor's fix is the setting to change"
          );
        }
      );

      await j.step(
        "the doctor command line says the same as the tool: same capabilities, same statuses; init prints a config and writes nothing",
        async () => {
          const bin = join(process.cwd(), "build", "bin.js");
          j.expect(existsSync(bin), "build/bin.js exists (the seed spawns it)");
          // The CLI runs with the environment the tool server gets: the AI settings the seed
          // gives every server (fake LLM) and the same overlay, so their verdicts can agree.
          const overlay: Record<string, string | undefined> = {
            SSE_ENABLED: "false",
            AGENT_RECLAIM_ENABLED: "false",
            ...aiServerEnv(),
            ...BARE_ENV,
          };
          const env: Record<string, string> = {};
          for (const [key, value] of Object.entries({
            ...process.env,
            ...overlay,
            GITHUB_OWNER: ctx.owner,
            GITHUB_REPO: ctx.repo,
          })) {
            if (value !== undefined) env[key] = value;
          }
          const server = await sibling(BARE_ENV);
          const fromTool = capabilitiesOf(
            await entity({ ...ctx, client: server }, "system", { action: "setup_readiness" }),
            "tool"
          );
          const cwd = scratch("seed-ops-cli-");
          const ran = spawnSync(process.execPath, [bin, "doctor", "--json"], {
            env,
            cwd,
            encoding: "utf8",
            timeout: 120_000,
          });
          j.expect(
            ran.status === 0 || ran.status === 1,
            `doctor exits 0 or 1, got ${String(ran.status)}: ${ran.stderr.slice(0, 300)}`
          );
          const out = rec(JSON.parse(ran.stdout), "doctor --json");
          const fromCli = capabilitiesOf(rec(out.readiness, "readiness"), "cli");
          for (const name of CAPABILITIES) {
            j.equal(
              cap(fromCli, name).status,
              cap(fromTool, name).status,
              `${name}: the CLI and the tool agree`
            );
          }
          j.equal(
            ran.status === 1,
            rec(out.report, "report").status === "broken",
            "exit code 1 exactly when the setup is broken"
          );
          j.expect(readdirSync(cwd).length === 0, "doctor writes nothing");

          const init = spawnSync(process.execPath, [bin, "init"], {
            env,
            cwd,
            encoding: "utf8",
            timeout: 120_000,
          });
          j.expect(
            init.stdout.includes(`GITHUB_OWNER=${ctx.owner}`) &&
              init.stdout.includes(`GITHUB_REPO=${ctx.repo}`),
            `init prints the client config for ${ctx.owner}/${ctx.repo}: ${init.stdout.slice(0, 300)}`
          );
          j.expect(
            /mcp_servers|claude mcp add/.test(init.stdout),
            "init prints a block for Claude Code and Codex"
          );
          const token = process.env.GITHUB_TOKEN;
          j.expect(
            token === undefined || token === "" || !init.stdout.includes(token),
            "init prints no secret"
          );
          j.expect(readdirSync(cwd).length === 0, "init writes nothing");
        }
      );

      await j.step(
        "Decision: who did what, and what was refused - the audit summary counts the journey's own refusals and names the code",
        async () => {
          const server = await sibling({
            ...BARE_ENV,
            MCP_READ_ONLY: "true",
            PROJECT_ID: projectId,
          });
          const sctx = { ...ctx, client: server };
          const before = Date.now();
          for (const args of [
            { action: "create", name: `seed-denied-${ctx.runId}-a`, color: "ededed" },
            { action: "create", name: `seed-denied-${ctx.runId}-b`, color: "ededed" },
          ]) {
            await expectRefusal(sctx, "manage_labels", args, "PolicyDenied");
          }
          await expectRefusal(
            sctx,
            "manage_issues",
            { action: "create", title: `Never written [${ctx.runId}]`, description: "refused" },
            "PolicyDenied"
          );
          const summary = await pollAudit(sctx, (s) => int(s.total, "total") >= 3);
          j.equal(summary.total, 3, "three refused writes were recorded, nothing else");
          j.equal(count(summary.byTool, "manage_labels", "byTool"), 2, "manage_labels: two calls");
          j.equal(count(summary.byTool, "manage_issues", "byTool"), 1, "manage_issues: one call");
          j.equal(arr(summary.byActor, "byActor").length, 1, "one caller made all three");
          j.equal(
            count(summary.refusals, "manage_labels.create: PolicyDenied", "refusals"),
            2,
            "refusals name tool, action and code, counted"
          );
          j.equal(
            count(summary.refusals, "manage_issues.create: PolicyDenied", "refusals"),
            1,
            "the other refusal is counted once"
          );
          j.equal(
            arr(summary.errors, "errors").length,
            0,
            "a policy refusal is a refusal, not an error"
          );
          const win = rec(summary.window, "window");
          j.expect(
            isoMs(win.from, "window.from") <= isoMs(win.to, "window.to"),
            "the window runs forward"
          );
          j.expect(
            isoMs(win.from, "window.from") >= before - 5_000,
            "and starts at the first record of this server"
          );

          const none = rec(
            await entity(sctx, "system", {
              action: "audit_summary",
              since: new Date(Date.now() + 3_600_000).toISOString(),
            }),
            "future summary"
          );
          j.equal(none.total, 0, "a window in the future holds nothing");
          const one = rec(
            await entity(sctx, "system", { action: "audit_summary", limit: 1 }),
            "limited summary"
          );
          j.equal(one.total, 1, "limit bounds the records read");

          // A typed refusal of a write that was allowed: recorded as an error, with its code.
          const normal = await sibling({ ...BARE_ENV, PROJECT_ID: projectId });
          const nctx = { ...ctx, client: normal };
          const refused = await send(nctx, "manage_milestones", {
            action: "update",
            milestoneId: String(mvp.number),
          });
          j.expect(refused.isError, "an update with nothing to update is refused");
          const errs = await pollAudit(nctx, (s) => int(s.total, "total") >= 1);
          const keys = arr(errs.errors, "errors").map((e) => String(rec(e, "error").key));
          j.expect(
            keys.some(
              (k) => k.startsWith("manage_milestones.update: ") && k.includes(String(refused.code))
            ),
            `the error is ranked with its code ${String(refused.code)}: ${JSON.stringify(keys)}`
          );
          j.equal(
            arr(errs.refusals, "refusals").length,
            0,
            "an allowed write that failed is no policy refusal"
          );
        }
      );
    } finally {
      await j.step("teardown: sibling servers and scratch directories removed", async () => {
        for (const close of closers.reverse()) await close().catch(() => undefined);
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      });
    }
  },
});

/** `audit_summary` until `done`: the audit sink flushes behind the call. */
async function pollAudit(ctx: SeedContext, done: (summary: Json) => boolean): Promise<Json> {
  return pollUntil(
    "audit_summary records the calls",
    async () => rec(await entity(ctx, "system", { action: "audit_summary" }), "audit_summary"),
    done,
    { timeoutMs: 20_000, everyMs: 1_000 }
  );
}
