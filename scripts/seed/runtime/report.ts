import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallRecord } from "./client";
import type { Manifest, Tier } from "./context";
import type { CoverageReport } from "./coverage";
import type { DomainResult } from "./dag";
import type { JourneyResult } from "./journey";

export interface CleanupSummary {
  at: string;
  attempted: number;
  cleaned: number;
  alreadyGone: number;
  failed: Array<{ domain: string; kind: string; id: string; error: string }>;
  skippedNoSpec: number;
  /** Entities removed with their project (no spec of their own). */
  cascaded?: number;
  /** Cascade entities whose project is not cleaned, so they are still there. */
  cascadeLeft?: number;
  /** Creates announced (write-ahead) whose result was never recorded: only `sweep` can find them. */
  unresolvedIntents?: number;
}

export interface RunSummary {
  runId: string;
  tier: Tier;
  owner: string;
  repo: string;
  startedAt: string;
  finishedAt?: string;
  /** True when every domain and journey that ran passed. */
  ok: boolean;
  /** Set while the run is still going or was killed before it finished: the verdicts so far, not a result. */
  partial?: boolean;
  /** Failure that prevented the run (server start, preflight argument, ...). */
  fatal?: string;
  /** off | fake | claude-cli | provider (`SEED_AI`), written by preflight as shared key "preflight.aiMode". Steps that need AI are skipped (`ai-off`) when off. */
  aiMode?: string;
  budget?: {
    source: string;
    startRemaining: number;
    endRemaining: number;
    used: number;
    limit: number;
    /** The hourly window reset during the run; `used` counts the points spent after each reset. */
    windowsRolled?: number;
  };
  domains: DomainResult[];
  journeys: JourneyResult[];
  /** Action coverage of a full run (see runtime/coverage.ts). */
  coverage?: CoverageReport;
  cleanup?: CleanupSummary;
}

export function summaryPath(artifactsDir: string): string {
  return join(artifactsDir, "summary.json");
}

export function writeSummary(artifactsDir: string, summary: RunSummary): void {
  writeFileSync(summaryPath(artifactsDir), `${JSON.stringify(summary, null, 2)}\n`);
}

export function readSummary(artifactsDir: string): RunSummary {
  const path = summaryPath(artifactsDir);
  if (!existsSync(path)) throw new Error(`no summary at ${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as RunSummary;
}

export function readCalls(artifactsDir: string): CallRecord[] {
  const path = join(artifactsDir, "calls.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as CallRecord);
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

function icon(status: string): string {
  if (status === "passed") return "PASS";
  if (status === "failed") return "FAIL";
  if (status === "blocked") return "BLOCKED";
  return "SKIP";
}

/**
 * Records the verdicts so far: summary.json and report.md, marked partial. Called after every
 * domain and journey, so a run that is killed keeps what it learned. The final `finish` writes
 * the same files without the mark.
 */
export function writePartialReport(
  artifactsDir: string,
  summary: RunSummary,
  manifest?: Manifest
): void {
  summary.partial = true;
  writeSummary(artifactsDir, summary);
  writeReport(artifactsDir, manifest);
}

/** Renders report.md from summary + calls + manifest and writes it. */
export function writeReport(artifactsDir: string, manifest?: Manifest): string {
  const summary = readSummary(artifactsDir);
  const calls = readCalls(artifactsDir);
  const out: string[] = [];

  out.push(`# Seed run ${summary.runId}`);
  out.push("");
  out.push(
    summary.partial
      ? `- Result: **PARTIAL** (the run is still going or was killed; ${summary.domains.length} domain(s) and ${summary.journeys.length} journey(s) have a verdict so far)`
      : `- Result: **${summary.ok ? "PASS" : "FAIL"}**`
  );
  out.push(`- Tier: ${summary.tier}`);
  out.push(`- AI mode: ${summary.aiMode ?? "not recorded"}`);
  out.push(`- Target: ${summary.owner}/${summary.repo}`);
  out.push(`- Started: ${summary.startedAt}`);
  if (summary.finishedAt) out.push(`- Finished: ${summary.finishedAt}`);
  if (summary.fatal) {
    out.push("");
    out.push("## Fatal error");
    out.push("");
    out.push("```");
    out.push(summary.fatal);
    out.push("```");
  }

  out.push("");
  out.push("## Domains");
  out.push("");
  if (summary.domains.length === 0) {
    out.push("_none ran_");
  } else {
    out.push("| Domain | Status | Wave | ms | Points | Detail |");
    out.push("|---|---|---|---|---|---|");
    for (const d of summary.domains) {
      out.push(
        `| ${d.name} | ${icon(d.status)} | ${d.wave} | ${d.ms} | ${d.points ?? "-"} | ${cell(d.error ?? d.reason ?? (d.overEstimate ? `above its estimate of ${d.estimate}` : ""))} |`
      );
    }
  }

  out.push("");
  out.push("## Journeys");
  out.push("");
  if (summary.journeys.length === 0) {
    out.push("_none ran_");
  } else {
    out.push("| Journey | Role | Status | Steps passed | ms | Detail |");
    out.push("|---|---|---|---|---|---|");
    for (const j of summary.journeys) {
      const passed = j.steps.filter((s) => s.status === "passed").length;
      const skipped = j.steps.filter((s) => s.status === "skipped").length;
      const blocked = j.steps.filter((s) => s.status === "blocked").length;
      const notes = [
        j.reason,
        skipped > 0 ? `${skipped} step(s) skipped (not counted green or red)` : undefined,
        blocked > 0 ? `${blocked} step(s) blocked` : undefined,
        j.overEstimate ? `${j.points} points, above its estimate of ${j.estimate}` : undefined,
        j.excluded ? "excluded" : undefined,
        j.serial ? "serial (ran alone)" : undefined,
      ].filter((n): n is string => n !== undefined);
      out.push(
        `| ${j.name} | ${j.role} | ${icon(j.status)} | ${passed}/${j.steps.length} | ${j.ms} | ${cell(notes.join("; "))} |`
      );
    }
    const measured = summary.journeys.filter((j) => (j.metrics?.length ?? 0) > 0);
    if (measured.length > 0) {
      out.push("");
      out.push("### Journey metrics");
      out.push("");
      out.push("| Journey | Metric | Value |");
      out.push("|---|---|---|");
      for (const j of measured) {
        for (const m of j.metrics ?? []) {
          out.push(`| ${j.name} | ${cell(m.name)} | ${m.value}${m.unit ? ` ${m.unit}` : ""} |`);
        }
      }
    }
    const failures = summary.journeys.flatMap((j) =>
      j.steps.filter((s) => s.status === "failed").map((s) => ({ journey: j.name, step: s }))
    );
    const skippedSteps = summary.journeys.flatMap((j) =>
      j.steps.filter((s) => s.status === "skipped").map((s) => ({ journey: j.name, step: s }))
    );
    if (skippedSteps.length > 0) {
      out.push("");
      out.push("### Skipped steps");
      out.push("");
      for (const { journey, step } of skippedSteps) {
        out.push(`- **${journey}** / ${step.title}: skipped (${step.skipped ?? "unspecified"})`);
      }
    }
    if (failures.length > 0) {
      out.push("");
      out.push("### Failed steps");
      out.push("");
      for (const { journey, step } of failures) {
        const call = step.failingCall
          ? ` (${step.failingCall.tool}/${step.failingCall.action}, code ${step.failingCall.code})`
          : "";
        out.push(`- **${journey}** / ${step.title}${call}: ${cell(step.error ?? "")}`);
      }
    }
  }

  out.push("");
  out.push("## Action coverage");
  out.push("");
  if (summary.coverage) {
    const c = summary.coverage;
    out.push(
      `- ${c.called}/${c.total} published actions called; ${c.uncalled.length} uncalled; ${c.allowed.length} allow-listed. ${c.enforced ? "Gate: **enforced**" : `Gate: not enforced (${c.notEnforced ?? "partial run"})`}`
    );
    for (const action of c.uncalled) out.push(`  - UNCALLED ${action}`);
    for (const n of c.notCovered) out.push(`  - not covered: ${n.reason} ${n.action}`);
    for (const a of c.allowed) out.push(`  - allow-listed ${a.action}: ${cell(a.reason)}`);
    for (const action of c.staleAllowances) {
      out.push(`  - STALE allow-list entry ${action} (called after all, or no longer published)`);
    }
  } else {
    out.push("_not measured (full runs only)_");
  }

  out.push("");
  out.push("## Rate-limit budget");
  out.push("");
  if (summary.budget) {
    const b = summary.budget;
    out.push(
      `- Source: ${b.source}; start ${b.startRemaining}/${b.limit}, end ${b.endRemaining}/${b.limit}, used ${b.used}${b.windowsRolled ? ` (hourly window reset ${b.windowsRolled}x during the run)` : ""}`
    );
  } else {
    out.push("_not measured_");
  }

  out.push("");
  out.push("## Calls");
  out.push("");
  const errors = calls.filter((c) => c.isError);
  out.push(`- Total: ${calls.length}, errors: ${errors.length}`);
  const codes = new Map<string, number>();
  for (const c of errors)
    codes.set(c.errorCode ?? "unknown", (codes.get(c.errorCode ?? "unknown") ?? 0) + 1);
  if (codes.size > 0) {
    out.push(`- Error codes: ${[...codes].map(([code, n]) => `${code} x${n}`).join(", ")}`);
  }
  out.push("");
  out.push("Top 10 largest responses:");
  out.push("");
  const largest = [...calls].sort((a, b) => b.bytes - a.bytes).slice(0, 10);
  if (largest.length === 0) {
    out.push("_no calls_");
  } else {
    out.push("| Bytes | Domain | Call | ms |");
    out.push("|---|---|---|---|");
    for (const c of largest)
      out.push(`| ${c.bytes} | ${c.domain} | ${c.tool}/${c.action} | ${c.ms} |`);
  }

  const entities = manifest?.entities;
  if (entities) {
    out.push("");
    out.push("## Manifest");
    out.push("");
    out.push(`- Entities recorded: ${entities.length}`);
    const pending = entities.filter(
      (e) => (e.cleanup || e.restCleanup || e.policyRestore || e.cascade) && !e.cleanedAt
    ).length;
    out.push(`- Awaiting cleanup: ${pending}`);
  }

  if (summary.cleanup) {
    const c = summary.cleanup;
    out.push("");
    out.push("## Cleanup");
    out.push("");
    out.push(
      `- ${c.at}: attempted ${c.attempted}, cleaned ${c.cleaned}, already gone ${c.alreadyGone}, failed ${c.failed.length}, no cleanup spec ${c.skippedNoSpec}, cascaded ${c.cascaded ?? 0}, cascade left ${c.cascadeLeft ?? 0}, unresolved intents ${c.unresolvedIntents ?? 0}`
    );
    for (const f of c.failed) out.push(`  - ${f.domain}/${f.kind} ${f.id}: ${cell(f.error)}`);
  }

  out.push("");
  const text = out.join("\n");
  writeFileSync(join(artifactsDir, "report.md"), text);
  return text;
}

/** One-screen human summary for stderr. */
export function humanSummary(summary: RunSummary): string {
  const lines = [`seed run ${summary.runId} (${summary.tier}): ${summary.ok ? "PASS" : "FAIL"}`];
  if (summary.fatal) lines.push(`  fatal: ${summary.fatal.split("\n")[0]}`);
  for (const d of summary.domains) {
    lines.push(`  domain ${d.name}: ${icon(d.status)}${d.error ? ` - ${d.error}` : ""}`);
  }
  for (const j of summary.journeys) lines.push(`  journey ${j.name}: ${icon(j.status)}`);
  const c = summary.coverage;
  if (c) {
    lines.push(
      `  action coverage: ${c.called}/${c.total}${c.enforced ? "" : ` (gate not enforced: ${c.notEnforced ?? "partial run"})`}`
    );
    for (const action of c.uncalled) lines.push(`    uncalled: ${action}`);
    for (const action of c.staleAllowances) lines.push(`    stale allow-list entry: ${action}`);
  }
  return lines.join("\n");
}
