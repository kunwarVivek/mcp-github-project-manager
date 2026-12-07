import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallRecord } from "./client";
import type { Manifest, Tier } from "./context";
import type { DomainResult } from "./dag";
import type { JourneyResult } from "./journey";

export interface CleanupSummary {
  at: string;
  attempted: number;
  cleaned: number;
  alreadyGone: number;
  failed: Array<{ domain: string; kind: string; id: string; error: string }>;
  skippedNoSpec: number;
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
  /** Failure that prevented the run (server start, preflight argument, ...). */
  fatal?: string;
  budget?: {
    source: string;
    startRemaining: number;
    endRemaining: number;
    used: number;
    limit: number;
  };
  domains: DomainResult[];
  journeys: JourneyResult[];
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
  return "SKIP";
}

/** Renders report.md from summary + calls + manifest and writes it. */
export function writeReport(artifactsDir: string, manifest?: Manifest): string {
  const summary = readSummary(artifactsDir);
  const calls = readCalls(artifactsDir);
  const out: string[] = [];

  out.push(`# Seed run ${summary.runId}`);
  out.push("");
  out.push(`- Result: **${summary.ok ? "PASS" : "FAIL"}**`);
  out.push(`- Tier: ${summary.tier}`);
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
        `| ${d.name} | ${icon(d.status)} | ${d.wave} | ${d.ms} | ${d.points ?? "-"} | ${cell(d.error ?? d.reason ?? "")} |`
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
      out.push(
        `| ${j.name} | ${j.role} | ${icon(j.status)} | ${passed}/${j.steps.length} | ${j.ms} | ${cell(j.reason ?? "")} |`
      );
    }
    const failures = summary.journeys.flatMap((j) =>
      j.steps.filter((s) => s.status === "failed").map((s) => ({ journey: j.name, step: s }))
    );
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
  out.push("## Rate-limit budget");
  out.push("");
  if (summary.budget) {
    const b = summary.budget;
    out.push(
      `- Source: ${b.source}; start ${b.startRemaining}/${b.limit}, end ${b.endRemaining}/${b.limit}, used ${b.used}`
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
    const pending = entities.filter((e) => e.cleanup && !e.cleanedAt).length;
    out.push(`- Awaiting cleanup: ${pending}`);
  }

  if (summary.cleanup) {
    const c = summary.cleanup;
    out.push("");
    out.push("## Cleanup");
    out.push("");
    out.push(
      `- ${c.at}: attempted ${c.attempted}, cleaned ${c.cleaned}, already gone ${c.alreadyGone}, failed ${c.failed.length}, no cleanup spec ${c.skippedNoSpec}`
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
  return lines.join("\n");
}
