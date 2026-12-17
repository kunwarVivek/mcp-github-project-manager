import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { domains as allDomains, journeys as allJourneys } from "./registry";
import { aiServerEnv, configureAi, resolveAiMode } from "./runtime/ai-mode";
import { RateBudget } from "./runtime/budget";
import {
  isSeedTransport,
  remoteFromEnv,
  SeedClient,
  SeedToolError,
  type SeedTransport,
} from "./runtime/client";
import {
  isTier,
  logTo,
  Manifest,
  type ManifestEntity,
  newRunId,
  type SeedContext,
  type Tier,
} from "./runtime/context";
import {
  type CoverageReport,
  computeCoverage,
  coverageFails,
  listActions,
} from "./runtime/coverage";
import { type DomainResult, runDag } from "./runtime/dag";
import { runRestCleanup } from "./runtime/github";
import type { JourneyResult } from "./runtime/journey";
import { parseConcurrency, runJourneyLanes } from "./runtime/lanes";
import {
  type CleanupSummary,
  humanSummary,
  type RunSummary,
  readCalls,
  readSummary,
  summaryPath,
  writePartialReport,
  writeReport,
  writeSummary,
} from "./runtime/report";
import {
  endHeldClaim,
  formatAge,
  isAlreadyGone,
  parseDuration,
  sweep,
  sweepTable,
} from "./runtime/sweep";

const USAGE = `usage: tsx scripts/seed/cli.ts <run|journey|cleanup|sweep|report> [options]
  --tier smoke|full      run: tier to execute (default smoke)
  --keep                 run: leave the created entities in place (default: clean up at the end,
                         also on SIGINT/SIGTERM or a crash of the run)
  --journeys a,b         journey: only these journeys (others keep their recorded result)
  --run-id <id>|latest   journey/cleanup/report: run to act on (default latest)
  --domains a,b          run: only these domains (dependencies must be included)
  --server-cmd "<cmd>"   command that starts the MCP server (default: node build/bin.js)
  --transport stdio|http stdio (default, SEED_TRANSPORT): spawn the server and talk over stdio.
                         http: talk to a RUNNING server over Streamable HTTP (SEED_MCP_URL,
                         default http://127.0.0.1:3001/mcp; bearer SEED_MCP_TOKEN, else
                         EVENTS_AUTH_TOKEN, else $SECRETS_DIR/EVENTS_AUTH_TOKEN). The server's
                         own config applies; checks needing their own config still spawn a local
                         stdio sibling.
  --concurrency N        run/journey: journeys running at once (default 3, SEED_CONCURRENCY);
                         journeys flagged serial run alone, journeys with dependsOn wait
  sweep [--older-than 24h] [--apply] [--owner o] [--repo r]
                         find leftovers WITHOUT a manifest (run-tagged projects, e2e project
                         families, seed-labelled issues/PRs, seed/* branches, seed agents, seed:*
                         labels) older than the cutoff; prints a table and deletes nothing
                         unless --apply
exit: 0 all green, 1 domain/journey/cleanup failure (a skipped or empty journey that was not
      excluded by --domains/--journeys fails; so does anything left after cleanup), 2 usage or
      preflight error`;

const SEED_ROOT = join(process.cwd(), ".seed");
const log = logTo("seed");

class UsageError extends Error {}

function fail(message: string): never {
  throw new UsageError(message);
}

function runDir(runId: string): string {
  return join(SEED_ROOT, "runs", runId);
}

function resolveRunId(value: string | undefined): string {
  const requested = value ?? "latest";
  if (requested !== "latest") {
    if (!existsSync(runDir(requested))) fail(`no such run: ${requested} (${runDir(requested)})`);
    return requested;
  }
  const latest = join(SEED_ROOT, "latest");
  if (!existsSync(latest)) fail("no runs yet: .seed/latest does not exist");
  const id = readFileSync(latest, "utf8").trim();
  if (!existsSync(runDir(id))) fail(`.seed/latest points at missing run ${id}`);
  return id;
}

function target(options: Options = {}): { owner: string; repo: string } {
  return {
    owner: options.owner || process.env.SEED_GITHUB_OWNER || "kunwarVivek",
    repo: options.repo || process.env.SEED_GITHUB_REPO || "mcp-gpm-e2e-scratch",
  };
}

/** The server's environment; AI variables follow `SEED_AI` (an `undefined` value removes one). */
function serverEnv(owner: string, repo: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    GITHUB_OWNER: owner,
    GITHUB_REPO: repo,
    ...aiServerEnv(),
  };
  if (process.env.GITHUB_TOKEN) env.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  return env;
}

function resolveTransport(options: Options): SeedTransport {
  const value = options.transport || process.env.SEED_TRANSPORT || "stdio";
  if (!isSeedTransport(value)) fail(`invalid --transport "${value}" (expected stdio or http)`);
  return value;
}

function resolveConcurrency(options: Options): number {
  try {
    return parseConcurrency(options.concurrency ?? process.env.SEED_CONCURRENCY);
  } catch (error) {
    return fail(errorText(error));
  }
}

function assertServerAvailable(serverCmd: string | undefined): void {
  if (serverCmd) return;
  if (!existsSync(join(process.cwd(), "build/bin.js"))) {
    fail("build/bin.js not found: run `pnpm run build` first or pass --server-cmd");
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Options {
  tier?: string;
  runId?: string;
  domains?: string;
  journeys?: string;
  serverCmd?: string;
  transport?: string;
  concurrency?: string;
  keep?: boolean;
  apply?: boolean;
  olderThan?: string;
  owner?: string;
  repo?: string;
}

function makeContext(
  client: SeedClient,
  manifest: Manifest,
  artifactsDir: string,
  budget: RateBudget
): SeedContext {
  return {
    runId: manifest.runId,
    tier: manifest.tier,
    owner: manifest.owner,
    repo: manifest.repo,
    client,
    manifest,
    log,
    artifactsDir,
    budget,
    shared: manifest.shared,
  };
}

async function startClient(
  options: Options,
  manifest: Manifest,
  artifactsDir: string
): Promise<SeedClient> {
  // Before the server starts: `fake` starts the stub whose address the server is given.
  await configureAi(resolveAiMode(manifest.shared.get("preflight.aiMode")), {
    remoteServer: resolveTransport(options) === "http",
  });
  return SeedClient.start({
    serverCmd: options.serverCmd,
    remote: remoteFromEnv(resolveTransport(options)),
    env: serverEnv(manifest.owner, manifest.repo),
    callsLogPath: join(artifactsDir, "calls.jsonl"),
  });
}

async function tryRead(budget: RateBudget): Promise<{
  remaining: number;
  limit: number;
  source: string;
} | null> {
  try {
    return await budget.read();
  } catch {
    // Measurement only: an unusable token is reported by the preflight domain.
    return null;
  }
}

function selectDomains(tier: Tier, requested: string | undefined) {
  const known = new Map(allDomains.map((d) => [d.name, d]));
  if (!requested) return allDomains.filter((d) => d.tiers.includes(tier));
  const names = requested
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) fail("--domains is empty");
  return names.map((name) => {
    const domain = known.get(name);
    if (!domain) fail(`unknown domain "${name}"; known: ${[...known.keys()].join(", ")}`);
    if (!domain.tiers.includes(tier)) fail(`domain "${name}" is not part of tier "${tier}"`);
    return domain;
  });
}

/** A skipped journey fails the run unless it was left out on purpose (tier, unselected domain, ai-off). */
function overallOk(
  domains: DomainResult[],
  journeys: JourneyResult[],
  fatal?: string,
  coverage?: CoverageReport
): boolean {
  return (
    !fatal &&
    domains.every((d) => d.status !== "failed") &&
    journeys.every(
      (j) => j.status === "passed" || (j.status === "skipped" && j.excluded === true)
    ) &&
    !(coverage && coverageFails(coverage))
  );
}

/**
 * Action coverage of a finished full run. The gate applies only when the run could have called
 * everything: every domain and journey selected and nothing failed or was left out (a failed
 * unit leaves its actions uncalled for a reason the run already reports).
 */
async function measureCoverage(
  client: SeedClient,
  artifactsDir: string,
  summary: RunSummary,
  options: Options
): Promise<CoverageReport | undefined> {
  if (summary.tier !== "full") return undefined;
  const calls = readCalls(artifactsDir);
  const aiOn = summary.aiMode !== "off";
  const report = computeCoverage(await listActions(client), calls, aiOn);
  // Without a model the AI journeys skip every step as `ai-off`: that is the reported "not covered",
  // not a reason to drop the gate for everything else.
  const leftOutForAi = (j: RunSummary["journeys"][number]) =>
    !aiOn &&
    j.status === "skipped" &&
    j.steps.length > 0 &&
    j.steps.every((s) => s.skipped === "ai-off");
  let notEnforced: string | undefined;
  if (options.domains) notEnforced = "--domains selects a subset";
  else if (summary.domains.some((d) => d.status !== "passed")) {
    notEnforced = "a domain did not pass";
  } else if (summary.journeys.some((j) => j.status !== "passed" && !leftOutForAi(j))) {
    notEnforced = "a journey did not pass or was left out";
  }
  return {
    ...report,
    enforced: notEnforced === undefined,
    ...(notEnforced ? { notEnforced } : {}),
  };
}

/** Anything the cleanup left behind: failed calls, entities without a spec, cascade orphans. */
function cleanupLeft(result: CleanupSummary): number {
  return result.failed.length + result.skippedNoSpec + (result.cascadeLeft ?? 0);
}

function recordAiMode(summary: RunSummary, manifest: Manifest): void {
  const mode = manifest.shared.get("preflight.aiMode");
  if (typeof mode === "string") summary.aiMode = mode;
}

const SIGNALS = ["SIGINT", "SIGTERM"] as const;
/** Cleanup after a signal is cut off here: a container that is being stopped will not wait longer. */
const SIGNAL_CLEANUP_MS = Number(process.env.SEED_SIGNAL_CLEANUP_MS ?? 60_000);

async function cmdRun(options: Options): Promise<number> {
  const tierValue = options.tier ?? "smoke";
  if (!isTier(tierValue)) fail(`invalid --tier "${tierValue}" (expected smoke or full)`);
  const tier: Tier = tierValue;
  const selected = selectDomains(tier, options.domains);
  const concurrency = resolveConcurrency(options);
  resolveTransport(options);
  assertServerAvailable(options.serverCmd);

  const { owner, repo } = target();
  const runId = newRunId();
  const artifactsDir = runDir(runId);
  const manifest = Manifest.create(artifactsDir, { runId, tier, owner, repo });
  writeFileSync(join(SEED_ROOT, "latest"), `${runId}\n`);

  const summary: RunSummary = {
    runId,
    tier,
    owner,
    repo,
    startedAt: manifest.startedAt,
    ok: false,
    domains: [],
    journeys: [],
  };
  log(
    `run ${runId} tier=${tier} target=${owner}/${repo} transport=${resolveTransport(options)} journeys x${concurrency} domains=${selected.map((d) => d.name)}`
  );

  let client: SeedClient | undefined;
  let cleanup: Promise<CleanupSummary> | undefined;
  /** Cleans exactly once, however it is reached (end of run, signal, crash). */
  const cleanUpOnce = (): Promise<CleanupSummary> | undefined => {
    if (options.keep || !client) return undefined;
    const live = client;
    cleanup ??= replayCleanup(live, manifest);
    return cleanup;
  };
  const finalize = async (): Promise<number> => {
    const cleaned = await cleanUpOnce();
    if (cleaned) {
      summary.cleanup = cleaned;
      if (cleanupLeft(cleaned) > 0) {
        process.stderr.write(
          `cleanup left ${cleanupLeft(cleaned)} entit(ies) behind: ${listLeft(cleaned)}\n  find them with: tsx scripts/seed/cli.ts sweep --older-than 0m\n`
        );
      }
      if (cleaned.unresolvedIntents) {
        process.stderr.write(
          `  ${cleaned.unresolvedIntents} create(s) announced but never recorded; \`sweep\` finds them by run tag\n`
        );
      }
    }
    const code = finish(summary, artifactsDir, manifest);
    return cleaned && cleanupLeft(cleaned) > 0 ? 1 : code;
  };

  /** Writes the partial report; set once the run has a manifest and a server. */
  let checkpointNow: (() => void) | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    summary.fatal = `interrupted by ${signal}`;
    // First what the run learned: the container may die before cleanup is done.
    if (checkpointNow) checkpointNow();
    else writePartialReport(artifactsDir, summary, manifest);
    log(
      `${signal}: partial report written; cleaning up before exit (at most ${SIGNAL_CLEANUP_MS}ms)`
    );
    const giveUp = new Promise<void>((resolve) => {
      setTimeout(() => {
        log(
          `cleanup after ${signal} did not finish in ${SIGNAL_CLEANUP_MS}ms: leaving it to \`sweep\``
        );
        resolve();
      }, SIGNAL_CLEANUP_MS).unref();
    });
    void Promise.race([finalize().then(() => undefined), giveUp])
      .catch((error: unknown) => log(`cleanup after ${signal} failed: ${errorText(error)}`))
      .finally(() => process.exit(130));
  };
  for (const signal of SIGNALS) process.once(signal, onSignal);

  try {
    try {
      client = await startClient(options, manifest, artifactsDir);
    } catch (error) {
      summary.fatal = `could not start the MCP server: ${errorText(error)}`;
      return finish(summary, artifactsDir, manifest);
    }

    const budget = new RateBudget(client);
    const ctx = makeContext(client, manifest, artifactsDir, budget);
    const start = await tryRead(budget);

    // Every verdict is written as it lands: a run that is killed keeps what it learned.
    const checkpoint = (): void => {
      try {
        writePartialReport(artifactsDir, summary, manifest);
      } catch (error) {
        log(`could not write the partial report: ${errorText(error)}`);
      }
    };
    checkpointNow = checkpoint;
    summary.domains = await runDag(ctx, selected, {
      onResult: (result) => {
        summary.domains.push(result);
        checkpoint();
      },
    });
    recordAiMode(summary, manifest);

    const succeeded = new Set(
      summary.domains.filter((d) => d.status === "passed").map((d) => d.name)
    );
    const selectedDomains = new Set(selected.map((d) => d.name));
    const live = client;
    summary.journeys = await runJourneyLanes(ctx, allJourneys, {
      succeededDomains: succeeded,
      selectedDomains,
      concurrency,
      onResult: (result) => {
        summary.journeys.push(result);
        checkpoint();
      },
      start: (journey) => {
        log(`journey ${journey.name}`);
        return { ...ctx, client: live.scoped(`journey:${journey.name}`), log: logTo(journey.name) };
      },
    });

    try {
      summary.coverage = await measureCoverage(client, artifactsDir, summary, options);
    } catch (error) {
      summary.fatal = `could not compute action coverage: ${errorText(error)}`;
    }

    const end = await tryRead(budget);
    if (start && end) {
      const usage = budget.usage;
      summary.budget = {
        source: start.source,
        startRemaining: start.remaining,
        endRemaining: end.remaining,
        used: usage.used,
        limit: start.limit,
        windowsRolled: usage.windowsRolled,
      };
    }
    return await finalize();
  } catch (error) {
    // A crash of the run itself must not strand what it created.
    summary.fatal = `run crashed: ${errorText(error)}`;
    return await finalize();
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    await client?.close().catch(() => undefined);
  }
}

function listLeft(result: CleanupSummary): string {
  const parts: string[] = [];
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`);
  if (result.skippedNoSpec > 0) parts.push(`${result.skippedNoSpec} without a cleanup spec`);
  if (result.cascadeLeft) parts.push(`${result.cascadeLeft} waiting on an undeleted project`);
  return parts.join(", ");
}

function finish(summary: RunSummary, artifactsDir: string, manifest: Manifest): number {
  summary.finishedAt = new Date().toISOString();
  summary.partial = undefined;
  summary.ok = overallOk(summary.domains, summary.journeys, summary.fatal, summary.coverage);
  if (summary.cleanup && cleanupLeft(summary.cleanup) > 0) summary.ok = false;
  writeSummary(artifactsDir, summary);
  // Ensure the call log exists even for a run that never reached the server.
  const calls = join(artifactsDir, "calls.jsonl");
  if (!existsSync(calls)) writeFileSync(calls, "");
  writeReport(artifactsDir, manifest);
  process.stderr.write(`${humanSummary(summary)}\nartifacts: ${artifactsDir}\n`);
  return summary.ok ? 0 : 1;
}

async function cmdJourney(options: Options): Promise<number> {
  const runId = resolveRunId(options.runId);
  const artifactsDir = runDir(runId);
  const manifest = Manifest.load(artifactsDir);
  const summary = readSummary(artifactsDir);
  assertServerAvailable(options.serverCmd);

  const succeeded = new Set(
    summary.domains.filter((d) => d.status === "passed").map((d) => d.name)
  );
  const selectedDomains = new Set(summary.domains.map((d) => d.name));
  resolveTransport(options);
  const client = await startClient(options, manifest, artifactsDir).catch((error: unknown) =>
    fail(`could not start the MCP server: ${errorText(error)}`)
  );
  try {
    const ctx = makeContext(client, manifest, artifactsDir, new RateBudget(client));
    const only = options.journeys?.split(",").map((n) => n.trim());
    // Left out on purpose: keep what the run recorded, or an excluded skip.
    const settled = new Map<string, JourneyResult>();
    for (const journey of allJourneys) {
      if (!only || only.includes(journey.name)) continue;
      settled.set(
        journey.name,
        summary.journeys.find((r) => r.name === journey.name) ?? {
          name: journey.name,
          role: journey.role,
          status: "skipped",
          ms: 0,
          steps: [],
          reason: "not selected by --journeys",
          excluded: true,
        }
      );
    }
    const results = await runJourneyLanes(ctx, allJourneys, {
      succeededDomains: succeeded,
      selectedDomains,
      concurrency: resolveConcurrency(options),
      settled,
      start: (journey) => {
        log(`journey ${journey.name}`);
        return {
          ...ctx,
          client: client.scoped(`journey:${journey.name}`),
          log: logTo(journey.name),
        };
      },
    });
    summary.journeys = results;
    summary.partial = undefined;
    recordAiMode(summary, manifest);
    summary.ok = overallOk(summary.domains, summary.journeys, summary.fatal);
    writeSummary(artifactsDir, summary);
    writeReport(artifactsDir, manifest);
    process.stderr.write(`${humanSummary(summary)}\n`);
    return summary.ok ? 0 : 1;
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Replays every entity's cleanup, newest first. Entities that die with their
 * project (`cascade`) are settled once every project entity is cleaned. A dead
 * server (a journey killed it) is restarted once.
 */
async function replayCleanup(client: SeedClient, manifest: Manifest): Promise<CleanupSummary> {
  const result: CleanupSummary = {
    at: new Date().toISOString(),
    attempted: 0,
    cleaned: 0,
    alreadyGone: 0,
    failed: [],
    skippedNoSpec: 0,
    cascaded: 0,
    cascadeLeft: 0,
    unresolvedIntents: manifest.intents.length,
  };
  const scoped = client.scoped("cleanup");
  let restarted = false;

  const clean = async (entity: ManifestEntity): Promise<void> => {
    if (entity.restCleanup) {
      const done = await runRestCleanup(entity.restCleanup);
      if (done === "alreadyGone") result.alreadyGone += 1;
      else result.cleaned += 1;
    } else if (entity.cleanup) {
      if (entity.cleanup.tool === "agent_manage" && entity.cleanup.args.action === "deregister") {
        await endHeldClaim(scoped, String(entity.cleanup.args.agentId));
      }
      await scoped.call(entity.cleanup.tool, entity.cleanup.args);
      result.cleaned += 1;
    }
  };

  for (const entity of [...manifest.entities].reverse()) {
    if (entity.cleanedAt || entity.cascade) continue;
    if (!entity.cleanup && !entity.restCleanup) {
      result.skippedNoSpec += 1;
      continue;
    }
    result.attempted += 1;
    try {
      try {
        await clean(entity);
      } catch (error) {
        if (!(error instanceof SeedToolError) || error.code !== "transport" || restarted)
          throw error;
        restarted = true;
        log("server is gone: restarting it to finish the cleanup");
        await client.restart();
        await clean(entity);
      }
      entity.cleanedAt = new Date().toISOString();
      entity.cleanupError = undefined;
    } catch (error) {
      if (error instanceof SeedToolError && isAlreadyGone(error)) {
        result.alreadyGone += 1;
        entity.cleanedAt = new Date().toISOString();
        entity.cleanupError = undefined;
      } else {
        const text = errorText(error);
        entity.cleanupError = text;
        result.failed.push({
          domain: entity.domain,
          kind: entity.kind,
          id: entity.id,
          error: text,
        });
        log(`could not clean ${entity.domain}/${entity.kind} ${entity.id}: ${text}`);
      }
    }
    manifest.save();
  }

  // Cascade entities went with their project; they are only settled when it is gone.
  const projects = manifest.entities.filter((e) => e.kind === "project");
  const projectsGone = projects.length > 0 && projects.every((p) => p.cleanedAt);
  for (const entity of manifest.entities) {
    if (!entity.cascade || entity.cleanedAt) continue;
    if (projectsGone) {
      entity.cleanedAt = new Date().toISOString();
      result.cascaded = (result.cascaded ?? 0) + 1;
    } else {
      result.cascadeLeft = (result.cascadeLeft ?? 0) + 1;
    }
  }
  manifest.save();
  return result;
}

async function cmdCleanup(options: Options): Promise<number> {
  const runId = resolveRunId(options.runId);
  const artifactsDir = runDir(runId);
  const manifest = Manifest.load(artifactsDir);
  assertServerAvailable(options.serverCmd);

  const client = await startClient(options, manifest, artifactsDir).catch((error: unknown) =>
    fail(`could not start the MCP server: ${errorText(error)}`)
  );
  let result: CleanupSummary;
  try {
    result = await replayCleanup(client, manifest);
  } finally {
    await client.close().catch(() => undefined);
  }

  const summary = existsSync(summaryPath(artifactsDir))
    ? readSummary(artifactsDir)
    : ({
        runId,
        tier: manifest.tier,
        owner: manifest.owner,
        repo: manifest.repo,
        startedAt: manifest.startedAt,
        ok: false,
        domains: [],
        journeys: [],
      } satisfies RunSummary);
  summary.cleanup = result;
  writeSummary(artifactsDir, summary);
  writeReport(artifactsDir, manifest);
  process.stderr.write(
    `cleanup ${runId}: cleaned ${result.cleaned}, already gone ${result.alreadyGone}, cascaded ${result.cascaded ?? 0}, failed ${result.failed.length}, no spec ${result.skippedNoSpec}, cascade left ${result.cascadeLeft ?? 0}\n`
  );
  for (const f of result.failed) {
    process.stderr.write(`  NOT CLEANED ${f.domain}/${f.kind} ${f.id}: ${f.error}\n`);
  }
  if (result.unresolvedIntents) {
    process.stderr.write(
      `  ${result.unresolvedIntents} create(s) announced but never recorded: run \`sweep\` to find them\n`
    );
  }
  return cleanupLeft(result) === 0 ? 0 : 1;
}

async function cmdSweep(options: Options): Promise<number> {
  assertServerAvailable(options.serverCmd);
  const { owner, repo } = target(options);
  const olderThanMs = parseDuration(options.olderThan ?? "24h");
  const client = await SeedClient.start({
    serverCmd: options.serverCmd,
    env: serverEnv(owner, repo),
  }).catch((error: unknown) => fail(`could not start the MCP server: ${errorText(error)}`));
  try {
    log(
      `sweep ${owner}/${repo}: leftovers older than ${formatAge(olderThanMs)} (${options.apply ? "APPLY" : "dry run"})`
    );
    const report = await sweep(client.scoped("sweep"), {
      owner,
      repo,
      olderThanMs,
      apply: options.apply === true,
    });
    if (report.found.length === 0) {
      process.stdout.write("nothing to sweep\n");
      return 0;
    }
    process.stdout.write(`${sweepTable(report.found, options.apply === true)}\n`);
    if (!options.apply) {
      process.stderr.write(
        `${report.found.length} leftover(s) found; nothing deleted. Re-run with --apply to remove them.\n`
      );
      return 0;
    }
    process.stderr.write(`swept ${report.found.length - report.failed}, failed ${report.failed}\n`);
    return report.failed === 0 ? 0 : 1;
  } finally {
    await client.close().catch(() => undefined);
  }
}

function cmdReport(options: Options): number {
  const runId = resolveRunId(options.runId);
  const artifactsDir = runDir(runId);
  const manifest = existsSync(join(artifactsDir, "manifest.json"))
    ? Manifest.load(artifactsDir)
    : undefined;
  writeReport(artifactsDir, manifest);
  process.stderr.write(`wrote ${join(artifactsDir, "report.md")}\n`);
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tier: { type: "string" },
      "run-id": { type: "string" },
      domains: { type: "string" },
      journeys: { type: "string" },
      "server-cmd": { type: "string" },
      transport: { type: "string" },
      concurrency: { type: "string" },
      keep: { type: "boolean" },
      apply: { type: "boolean" },
      "older-than": { type: "string" },
      owner: { type: "string" },
      repo: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stderr.write(`${USAGE}\n`);
    return 0;
  }
  const options: Options = {
    tier: values.tier,
    runId: values["run-id"],
    domains: values.domains,
    journeys: values.journeys,
    serverCmd: values["server-cmd"],
    transport: values.transport,
    concurrency: values.concurrency,
    keep: values.keep,
    apply: values.apply,
    olderThan: values["older-than"],
    owner: values.owner,
    repo: values.repo,
  };
  mkdirSync(join(SEED_ROOT, "runs"), { recursive: true });

  switch (positionals[0]) {
    case "run":
      return cmdRun(options);
    case "journey":
      return cmdJourney(options);
    case "cleanup":
      return cmdCleanup(options);
    case "sweep":
      return cmdSweep(options);
    case "report":
      return cmdReport(options);
    default:
      return fail(`unknown or missing command "${positionals[0] ?? ""}"`);
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const parseCode = error instanceof Error && "code" in error ? String(error.code) : "";
    const usage = error instanceof UsageError || parseCode.startsWith("ERR_PARSE_ARGS");
    process.stderr.write(`seed: ${errorText(error)}\n`);
    if (usage) process.stderr.write(`${USAGE}\n`);
    process.exit(usage ? 2 : 1);
  }
);
