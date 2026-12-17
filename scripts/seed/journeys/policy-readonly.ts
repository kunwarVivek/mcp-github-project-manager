import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, type Json, type RawReply, type SeedClient } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { gh, githubToken } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import { act, arr, entity, listPage, rec, send, str } from "./support";

const JOURNEY = "policy-readonly";
const POLICY_DENIED = "PolicyDenied";
const DENY_LIST = "manage_milestones.delete,manage_releases.*";

type Effect = "read" | "write" | "destructive";

interface ActionRow {
  tool: string;
  action: string;
  effect: Effect;
  required: string[];
  /** Optional parameters this action itself declares (the tool schema is the union of all its actions). */
  optional: string[];
}

type Schema = Json;

/** The first usable (non-null) alternative of a (possibly union) JSON schema. */
function firstVariant(schema: Schema): Schema {
  for (const key of ["anyOf", "oneOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      const usable = variants.filter(isRecord).find((v) => v.type !== "null");
      if (usable) return { ...schema, ...firstVariant(usable) };
    }
  }
  if (Array.isArray(schema.allOf)) {
    const merged: Schema = { ...schema };
    for (const part of schema.allOf.filter(isRecord)) Object.assign(merged, firstVariant(part));
    return merged;
  }
  return schema;
}

/**
 * A value the JSON schema accepts: enum/const, patterns and formats, bounds, arrays of valid
 * items and objects with their required keys, recursively. Strings are the probe `marker` where
 * nothing constrains them.
 */
function valueFor(raw: Schema, marker: string, depth = 0): unknown {
  const schema = firstVariant(raw);
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if ("default" in schema && depth > 0 && schema.default !== undefined) return schema.default;
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  if (type === "integer" || type === "number") {
    const min =
      typeof schema.minimum === "number"
        ? schema.minimum
        : typeof schema.exclusiveMinimum === "number"
          ? schema.exclusiveMinimum + 1
          : 1;
    const value = Math.max(min, 1);
    return typeof schema.maximum === "number" ? Math.min(value, schema.maximum) : value;
  }
  if (type === "boolean") return false;
  if (type === "array") {
    const min = typeof schema.minItems === "number" ? schema.minItems : 0;
    const items = isRecord(schema.items) ? schema.items : {};
    return Array.from({ length: min }, () => valueFor(items, marker, depth + 1));
  }
  if (type === "object" || isRecord(schema.properties)) {
    const props = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    const out: Json = {};
    for (const key of required) {
      out[key] = valueFor(isRecord(props[key]) ? props[key] : {}, marker, depth + 1);
    }
    return out;
  }
  return stringFor(schema, marker);
}

function stringFor(schema: Schema, marker: string): string {
  const now = new Date().toISOString();
  const byFormat: Record<string, string> = {
    "date-time": now,
    date: now.slice(0, 10),
    time: now.slice(11),
    uri: `https://example.invalid/${marker}`,
    url: `https://example.invalid/${marker}`,
    email: "probe@example.invalid",
    uuid: "00000000-0000-4000-8000-000000000000",
  };
  const candidates = [
    typeof schema.format === "string" ? byFormat[schema.format] : undefined,
    marker,
    "999999",
    "seed-policy-probe",
    "PVT_kwDOseedpolicyprobe",
    now,
    now.slice(0, 10),
    "1",
    "a",
  ].filter((c): c is string => c !== undefined);
  const minLength = typeof schema.minLength === "number" ? schema.minLength : 0;
  const maxLength =
    typeof schema.maxLength === "number" ? schema.maxLength : Number.MAX_SAFE_INTEGER;
  const pattern = typeof schema.pattern === "string" ? new RegExp(schema.pattern) : undefined;
  const fits = (c: string) =>
    c.length >= minLength && c.length <= maxLength && (!pattern || pattern.test(c));
  return candidates.find(fits) ?? candidates[0] ?? marker;
}

/**
 * Every action of every tool with the effect `discover_tools` publishes for it, plus each tool's
 * flat input schema (the compound tools publish one object with every parameter of every action).
 * Built from the live server, so a new action is covered the day it is added.
 */
async function actionTable(
  client: SeedClient
): Promise<{ rows: ActionRow[]; schemas: Map<string, Json> }> {
  const listed = await client.mcp.listTools();
  const schemas = new Map<string, Json>();
  const enumOf = new Map<string, string[]>();
  for (const tool of listed.tools) {
    const props = isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
    schemas.set(tool.name, props);
    const action = props.action;
    if (isRecord(action) && Array.isArray(action.enum)) {
      enumOf.set(tool.name, action.enum.map(String));
    }
  }

  const overview = rec((await client.call("discover_tools", {})).data, "discover_tools");
  const published = new Map<string, { effect: Effect; required: string[]; optional: string[] }>();
  for (const domain of Object.keys(overview)) {
    if (domain === "aiStatus" || domain === "hint") continue;
    const full = rec((await client.call("discover_tools", { domain })).data, `catalog.${domain}`);
    const tools = str(full.tool, `catalog.${domain}.tool`)
      .split("/")
      .map((t) => t.trim());
    for (const detail of arr(full.actionDetails, `catalog.${domain}.actionDetails`)) {
      const d = rec(detail, `catalog.${domain} action`);
      const effect = str(d.effect, "effect");
      if (effect !== "read" && effect !== "write" && effect !== "destructive") {
        throw new Error(`catalog.${domain}.${String(d.action)} has effect "${effect}"`);
      }
      for (const tool of tools) {
        published.set(`${tool}.${str(d.action, "action")}`, {
          effect,
          required: arr(d.required, "required").map(String),
          optional: arr(d.optional, "optional").map(String),
        });
      }
    }
  }

  const rows: ActionRow[] = [];
  const unpublished: string[] = [];
  for (const [tool, actions] of enumOf) {
    for (const action of actions) {
      const entry = published.get(`${tool}.${action}`);
      if (entry) rows.push({ tool, action, ...entry });
      else unpublished.push(`${tool}.${action}`);
    }
  }
  if (unpublished.length > 0) {
    throw new Error(
      `actions the tools accept but discover_tools does not publish an effect for: ${unpublished.join(", ")}`
    );
  }
  return { rows, schemas };
}

/**
 * The smallest arguments the input schema accepts for a row: every required parameter, valued
 * from its published JSON schema. Ids point at nothing real and `dryRun` is set only where the
 * action itself declares it, so a call that was wrongly let through cannot touch anything of the
 * seed's, and every call is valid for its action: only the policy can refuse it.
 */
function minimalArgs(row: ActionRow, schemas: Map<string, Json>, marker: string): Json {
  const props = schemas.get(row.tool) ?? {};
  const args: Json = { action: row.action };
  const named: Record<string, unknown> = {
    projectId: "PVT_kwDOseedpolicyprobe",
    issueId: "999999",
    taskId: "999999",
    sprintId: "seed-policy-probe",
    agentId: "seed-policy-probe",
    reviewerId: "seed-policy-probe",
    milestoneId: "999999",
    releaseId: "999999",
    pullNumber: 999999,
    branch: marker,
    tagName: marker,
  };
  for (const name of row.required) {
    if (name === "action") continue;
    if (name in named) {
      args[name] = named[name];
      continue;
    }
    args[name] = valueFor(isRecord(props[name]) ? props[name] : {}, marker);
  }
  if (row.optional.includes("dryRun") && !row.required.includes("dryRun")) args.dryRun = true;
  return args;
}

function describe(reply: RawReply): string {
  return `${reply.code ?? (reply.isError ? "error" : "ok")}: ${reply.message.slice(0, 140)}`;
}

/** Reads that spend model quota when an AI provider is configured: never probed. */
const isAiTool = (tool: string) => tool.startsWith("ai_");

/**
 * Role: platform operator who restricts what an agent fleet may do. `MCP_READ_ONLY` and
 * `MCP_DENY_ACTIONS` are server environment, so each policy runs on its own sibling server. The
 * table of actions comes from `discover_tools`: every write or destructive action must be refused,
 * naming the policy, before anything reaches GitHub; every read must still work.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["preflight"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const marker = `seed-policy-${ctx.runId}`;
    const dirs: string[] = [];
    const closers: Array<() => Promise<void>> = [];
    const scratch = (): string => {
      const dir = mkdtempSync(join(tmpdir(), "seed-policy-"));
      dirs.push(dir);
      return dir;
    };
    const start = async (env: Record<string, string>): Promise<SeedContext> => {
      const client = await ctx.client.sibling({
        ...env,
        CACHE_DIRECTORY: scratch(),
        AUDIT_LOG_PATH: join(scratch(), "mutations.jsonl"),
      });
      closers.push(() => client.close());
      return { ...ctx, client };
    };

    try {
      // ---- MCP_READ_ONLY -------------------------------------------------------------
      const ro = await j.step("setup: a server started with MCP_READ_ONLY=true", () =>
        start({ MCP_READ_ONLY: "true" })
      );
      if (ro === undefined) return;
      const table = await j.step("the action table comes from the live catalog", async () => {
        const built = await actionTable(ro.client);
        const effects = new Set(built.rows.map((r) => r.effect));
        j.expect(
          effects.has("read") && effects.has("write") && effects.has("destructive"),
          "the catalog must publish read, write and destructive actions"
        );
        j.expect(
          built.rows.length >= 150,
          `expected the full action surface, got ${built.rows.length} actions`
        );
        return built;
      });
      if (table === undefined) return;
      const writes = table.rows.filter((r) => r.effect !== "read");
      const reads = table.rows.filter((r) => r.effect === "read");

      await j.step("system.policy reports read-only mode", async () => {
        const policy = await entity(ro, "system", { action: "policy" });
        const actions = rec(policy.actions, "policy.actions");
        j.equal(actions.readOnly, true, "policy.actions.readOnly is true");
        j.expect(Array.isArray(actions.deny), "policy.actions.deny is a list");
      });

      await j.step(
        `every write and destructive action (${writes.length}) answers ${POLICY_DENIED} naming the policy`,
        async () => {
          const wrong: string[] = [];
          for (const row of writes) {
            const reply = await send(ro, row.tool, minimalArgs(row, table.schemas, marker));
            const named =
              reply.isError &&
              reply.code === POLICY_DENIED &&
              /read-only/i.test(reply.message) &&
              reply.message.includes(`${row.tool}.${row.action}`) &&
              reply.message.includes("MCP_READ_ONLY");
            if (!named)
              wrong.push(`${row.tool}.${row.action} (${row.effect}) -> ${describe(reply)}`);
          }
          j.expect(
            wrong.length === 0,
            `${wrong.length} write actions were not refused by the read-only policy:\n${wrong.slice(0, 12).join("\n")}`
          );
        }
      );

      await j.step(
        "the refusal came before any GitHub call: nothing was created, and the refusal is audited",
        async () => {
          const token = await githubToken();
          const base = `/repos/${ctx.owner}/${ctx.repo}`;
          const mentions = (rows: unknown, field: string) =>
            arr(rows, "rows").filter((r) => String(rec(r, "row")[field] ?? "").includes(marker));
          j.equal(
            mentions(await gh(token, "GET", `${base}/issues?state=all&per_page=50`), "title")
              .length,
            0,
            "no issue carries the probe marker"
          );
          j.equal(
            mentions(await gh(token, "GET", `${base}/labels?per_page=100`), "name").length,
            0,
            "no label carries the probe marker"
          );
          j.equal(
            mentions(await gh(token, "GET", `${base}/milestones?state=all&per_page=50`), "title")
              .length,
            0,
            "no milestone carries the probe marker"
          );
          const audited = await pollUntil(
            "the refused create reaches the audit log",
            async () =>
              listPage(
                (
                  await ro.client.call("system", {
                    action: "audit_query",
                    tool: "manage_issues",
                    toolAction: "create",
                    outcome: "error",
                    limit: 20,
                  })
                ).data,
                "audit"
              ).items,
            (items) => items.some((r) => String(r.error ?? "").includes(POLICY_DENIED)),
            { timeoutMs: 15_000, everyMs: 1_000 }
          );
          j.expect(audited.length >= 1, "the refused create is audited as a PolicyDenied error");
        }
      );

      await j.step("every read action still works: none is refused as policy", async () => {
        const refused: string[] = [];
        for (const row of reads.filter((r) => !isAiTool(r.tool))) {
          const reply = await send(ro, row.tool, minimalArgs(row, table.schemas, marker));
          if (reply.code === POLICY_DENIED) refused.push(`${row.tool}.${row.action}`);
        }
        j.expect(
          refused.length === 0,
          `reads refused by the read-only policy: ${refused.join(", ")}`
        );
        listPage(
          (await ro.client.call("manage_issues", { action: "list", limit: 1 })).data,
          "issues"
        );
        listPage(
          (await ro.client.call("manage_milestones", { action: "list", limit: 1 })).data,
          "milestones"
        );
        await entity(ro, "system", { action: "health_check" });
      });

      // ---- MCP_DENY_ACTIONS ----------------------------------------------------------
      const deny = await j.step(`setup: a server started with MCP_DENY_ACTIONS=${DENY_LIST}`, () =>
        start({ MCP_DENY_ACTIONS: DENY_LIST })
      );
      if (deny === undefined) return;

      await j.step("system.policy lists exactly the deny rules and is not read-only", async () => {
        const actions = rec(
          (await entity(deny, "system", { action: "policy" })).actions,
          "policy.actions"
        );
        j.equal(actions.readOnly, false, "read-only is off");
        j.equal(actions.deny, DENY_LIST.split(","), "the deny list is what was configured");
      });

      await j.step(
        "manage_milestones.delete is refused by its rule; the other milestone actions are not",
        async () => {
          const row = table.rows.find(
            (r) => r.tool === "manage_milestones" && r.action === "delete"
          );
          j.expect(row !== undefined, "manage_milestones.delete is in the catalog");
          if (!row) return;
          const refused = await send(deny, row.tool, minimalArgs(row, table.schemas, marker));
          j.equal(refused.code, POLICY_DENIED, "the delete is refused");
          j.expect(
            refused.message.includes("denied by policy (manage_milestones.delete)") &&
              refused.message.includes("MCP_DENY_ACTIONS"),
            `the refusal names the rule and the setting: ${refused.message}`
          );
          // Reads, and `update` against a milestone that does not exist: nothing is created.
          const others = table.rows.filter(
            (r) => r.tool === "manage_milestones" && (r.effect === "read" || r.action === "update")
          );
          const wrongly: string[] = [];
          for (const other of others) {
            const reply = await send(deny, other.tool, minimalArgs(other, table.schemas, marker));
            if (reply.code === POLICY_DENIED) wrongly.push(other.action);
          }
          j.expect(wrongly.length === 0, `milestone actions refused without a rule: ${wrongly}`);
          listPage(
            (await deny.client.call("manage_milestones", { action: "list", limit: 1 })).data,
            "milestones"
          );
        }
      );

      await j.step(
        "manage_releases.* refuses every release action, reads included, and nothing else",
        async () => {
          const releases = table.rows.filter((r) => r.tool === "manage_releases");
          j.expect(releases.length >= 5, "the releases tool publishes its actions");
          for (const row of releases) {
            const reply = await send(deny, row.tool, minimalArgs(row, table.schemas, marker));
            j.equal(reply.code, POLICY_DENIED, `${row.action} is refused`);
            j.expect(
              reply.message.includes("denied by policy (manage_releases.*)"),
              `${row.action}: the refusal names the rule: ${reply.message}`
            );
          }
          const stray: string[] = [];
          const allowedReads = reads.filter(
            (r) => r.tool !== "manage_releases" && !isAiTool(r.tool)
          );
          for (const row of allowedReads) {
            const reply = await send(deny, row.tool, minimalArgs(row, table.schemas, marker));
            if (reply.code === POLICY_DENIED) stray.push(`${row.tool}.${row.action}`);
          }
          j.expect(stray.length === 0, `actions refused although no rule names them: ${stray}`);
        }
      );

      await j.step(
        "the same server still performs an allowed write (the deny list is not a read-only mode)",
        async () => {
          await act(deny, "manage_labels", {
            action: "create",
            name: marker,
            color: "ededed",
            description: `Seed journey ${JOURNEY}, run ${ctx.runId}`,
          });
          ctx.manifest.record({ domain: `journey:${JOURNEY}`, kind: "label", id: marker });
        }
      );
    } finally {
      await j.step("teardown: stop the sibling servers", async () => {
        for (const close of closers.reverse()) await close().catch(() => undefined);
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      });
    }
  },
});
