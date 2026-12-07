import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { domains as allDomains, journeys as allJourneys } from "./registry";
import { RateBudget } from "./runtime/budget";
import { SeedClient, SeedToolError } from "./runtime/client";
import { isTier, logTo, Manifest, newRunId, type SeedContext, type Tier } from "./runtime/context";
import { type DomainResult, runDag } from "./runtime/dag";
import { runRestCleanup } from "./runtime/github";
import { type JourneyResult, runJourney } from "./runtime/journey";
import {
  type CleanupSummary,
  humanSummary,
  type RunSummary,
  readSummary,
  summaryPath,
  writeReport,
  writeSummary,
} from "./runtime/report";

const USAGE = `usage: tsx scripts/seed/cli.ts <run|journey|cleanup|report> [options]
  --tier smoke|full      run: tier to execute (default smoke)
  --journeys a,b         journey: only these journeys (others keep their recorded result)
  --run-id <id>|latest   journey/cleanup/report: run to act on (default latest)
  --domains a,b          run: only these domains (dependencies must be included)
  --server-cmd "<cmd>"   command that starts the MCP server (default: node build/bin.js)
exit: 0 all green, 1 domain/journey/cleanup failure, 2 usage or preflight error`;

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

function target(): { owner: string; repo: string } {
  return {
    owner: process.env.SEED_GITHUB_OWNER || "kunwarVivek",
    repo: process.env.SEED_GITHUB_REPO || "mcp-gpm-e2e-scratch",
  };
}

function serverEnv(owner: string, repo: string): Record<string, string> {
  const env: Record<string, string> = { GITHUB_OWNER: owner, GITHUB_REPO: repo };
  if (process.env.GITHUB_TOKEN) env.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  return env;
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
  return SeedClient.start({
    serverCmd: options.serverCmd,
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

function overallOk(domains: DomainResult[], journeys: JourneyResult[], fatal?: string): boolean {
  return (
    !fatal &&
    domains.every((d) => d.status !== "failed") &&
    journeys.every((j) => j.status !== "failed")
  );
}

async function cmdRun(options: Options): Promise<number> {
  const tierValue = options.tier ?? "smoke";
  if (!isTier(tierValue)) fail(`invalid --tier "${tierValue}" (expected smoke or full)`);
  const tier: Tier = tierValue;
  const selected = selectDomains(tier, options.domains);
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
  log(`run ${runId} tier=${tier} target=${owner}/${repo} domains=${selected.map((d) => d.name)}`);

  let client: SeedClient | undefined;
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

    summary.domains = await runDag(ctx, selected);

    const succeeded = new Set(
      summary.domains.filter((d) => d.status === "passed").map((d) => d.name)
    );
    for (const journey of allJourneys) {
      log(`journey ${journey.name}`);
      summary.journeys.push(
        await runJourney({ ...ctx, client: client.scoped(`journey:${journey.name}`) }, journey, {
          succeededDomains: succeeded,
        })
      );
    }

    const end = await tryRead(budget);
    if (start && end) {
      summary.budget = {
        source: start.source,
        startRemaining: start.remaining,
        endRemaining: end.remaining,
        used: Math.max(0, start.remaining - end.remaining),
        limit: start.limit,
      };
    }
    return finish(summary, artifactsDir, manifest);
  } finally {
    await client?.close().catch(() => undefined);
  }
}

function finish(summary: RunSummary, artifactsDir: string, manifest: Manifest): number {
  summary.finishedAt = new Date().toISOString();
  summary.ok = overallOk(summary.domains, summary.journeys, summary.fatal);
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
  const client = await startClient(options, manifest, artifactsDir).catch((error: unknown) =>
    fail(`could not start the MCP server: ${errorText(error)}`)
  );
  try {
    const ctx = makeContext(client, manifest, artifactsDir, new RateBudget(client));
    const results: JourneyResult[] = [];
    const only = options.journeys?.split(",").map((n) => n.trim());
    for (const journey of allJourneys) {
      if (only && !only.includes(journey.name)) {
        const recorded = summary.journeys.find((r) => r.name === journey.name);
        if (recorded) results.push(recorded);
        continue;
      }
      log(`journey ${journey.name}`);
      results.push(
        await runJourney({ ...ctx, client: client.scoped(`journey:${journey.name}`) }, journey, {
          succeededDomains: succeeded,
        })
      );
    }
    summary.journeys = results;
    summary.ok = overallOk(summary.domains, summary.journeys, summary.fatal);
    writeSummary(artifactsDir, summary);
    writeReport(artifactsDir, manifest);
    process.stderr.write(`${humanSummary(summary)}\n`);
    return summary.ok ? 0 : 1;
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** A cleanup call that fails because the entity is already gone counts as done. */
function isAlreadyGone(error: SeedToolError): boolean {
  if (error.code === "-31002" || error.code === "-32001") return true;
  if (error.code === "NOT_FOUND" || error.code === "AGENT_NOT_FOUND") return true;
  return /not found|already (deleted|closed|removed)|does not exist|could not resolve|404/i.test(
    error.message
  );
}

async function cmdCleanup(options: Options): Promise<number> {
  const runId = resolveRunId(options.runId);
  const artifactsDir = runDir(runId);
  const manifest = Manifest.load(artifactsDir);
  assertServerAvailable(options.serverCmd);

  const result: CleanupSummary = {
    at: new Date().toISOString(),
    attempted: 0,
    cleaned: 0,
    alreadyGone: 0,
    failed: [],
    skippedNoSpec: 0,
  };

  const client = await startClient(options, manifest, artifactsDir).catch((error: unknown) =>
    fail(`could not start the MCP server: ${errorText(error)}`)
  );
  try {
    const scoped = client.scoped("cleanup");
    for (const entity of [...manifest.entities].reverse()) {
      if (entity.cleanedAt) continue;
      if (!entity.cleanup && !entity.restCleanup) {
        result.skippedNoSpec += 1;
        continue;
      }
      result.attempted += 1;
      try {
        if (entity.restCleanup) {
          const done = await runRestCleanup(entity.restCleanup);
          if (done === "alreadyGone") result.alreadyGone += 1;
          else result.cleaned += 1;
        } else if (entity.cleanup) {
          await scoped.call(entity.cleanup.tool, entity.cleanup.args);
          result.cleaned += 1;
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
    `cleanup ${runId}: cleaned ${result.cleaned}, already gone ${result.alreadyGone}, failed ${result.failed.length}, no spec ${result.skippedNoSpec}\n`
  );
  for (const f of result.failed) {
    process.stderr.write(`  NOT CLEANED ${f.domain}/${f.kind} ${f.id}: ${f.error}\n`);
  }
  return result.failed.length === 0 ? 0 : 1;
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
  };
  mkdirSync(join(SEED_ROOT, "runs"), { recursive: true });

  switch (positionals[0]) {
    case "run":
      return cmdRun(options);
    case "journey":
      return cmdJourney(options);
    case "cleanup":
      return cmdCleanup(options);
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
