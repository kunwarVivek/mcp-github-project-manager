import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JourneyResult } from "../../../../scripts/seed/runtime/journey";
import { journeyVerdict } from "../../../../scripts/seed/runtime/lanes";
import {
  type RunSummary,
  readSummary,
  writePartialReport,
  writeReport,
  writeSummary,
} from "../../../../scripts/seed/runtime/report";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const journey = (over: Partial<JourneyResult>): JourneyResult => ({
  name: "insight-catalogue",
  role: "pm",
  status: "passed",
  ms: 5,
  steps: [{ title: "a step", status: "passed", ms: 1 }],
  ...over,
});

const base = (): RunSummary => ({
  runId: "r1",
  tier: "full",
  owner: "o",
  repo: "r",
  startedAt: "2026-01-01T00:00:00Z",
  ok: false,
  domains: [{ name: "project", status: "passed", ms: 1, wave: 1, points: 3 }],
  journeys: [],
});

describe("progressive seed report", () => {
  it("a killed run keeps the verdicts so far, marked partial, and the final write drops the mark", () => {
    const dir = mkdtempSync(join(tmpdir(), "seed-report-"));
    dirs.push(dir);
    const summary = base();
    writeSummary(dir, summary);

    summary.journeys.push(journey({ name: "worker-loop" }));
    writePartialReport(dir, summary);
    const partial = readFileSync(join(dir, "report.md"), "utf8");
    expect(partial).toContain("**PARTIAL**");
    expect(partial).toContain("worker-loop");
    expect(partial).not.toContain("Result: **PASS**");
    expect(readSummary(dir).partial).toBe(true);

    summary.journeys.push(journey({ name: "pm-brief" }));
    writePartialReport(dir, summary);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("pm-brief");

    summary.partial = undefined;
    summary.ok = true;
    writeSummary(dir, summary);
    writeReport(dir);
    const final = readFileSync(join(dir, "report.md"), "utf8");
    expect(final).toContain("Result: **PASS**");
    expect(final).not.toContain("PARTIAL");
  });
});

describe("journey verdict line", () => {
  it("mirrors the domain lines: passed with points, FAILED with the first failure on one line", () => {
    expect(journeyVerdict(journey({ points: 42 }))).toBe("passed (42 points)");
    const failed = journey({
      status: "failed",
      steps: [
        { title: "ok", status: "passed", ms: 1 },
        { title: "the check", status: "failed", ms: 1, error: "expected 2\ngot 0" },
        { title: "later", status: "failed", ms: 1, error: "other" },
      ],
    });
    expect(journeyVerdict(failed)).toBe("FAILED: the check: expected 2 got 0");
    expect(journeyVerdict(journey({ status: "skipped", reason: "ai-off" }))).toBe(
      "skipped: ai-off"
    );
  });
});
