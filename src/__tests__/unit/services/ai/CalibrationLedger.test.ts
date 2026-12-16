import { describe, expect, it } from "vitest";
import { AGENT_REGISTRY_BRANCH } from "../../../../domain/agent-orchestration-types";
import {
  boundPerProject,
  MAX_CALIBRATION_RECORDS_PER_PROJECT,
} from "../../../../domain/calibration";
import {
  CALIBRATION_FILE,
  RegistryCalibrationStore,
} from "../../../../infrastructure/history/RegistryCalibrationStore";
import { CalibrationLedger } from "../../../../services/ai/CalibrationLedger";
import { SprintCapacityAnalyzer } from "../../../../services/ai/SprintCapacityAnalyzer";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

const sleep = async () => {};

function setup() {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  const ledger = () =>
    new CalibrationLedger(
      new RegistryCalibrationStore(fake.asFactory(), { sleep, ensureBranch: async () => {} })
    );
  return { fake, ledger };
}

const entry = (
  taskId: string,
  estimatedPoints: number,
  actualPoints: number,
  projectId = "P1"
) => ({
  projectId,
  taskId,
  estimatedPoints,
  actualPoints,
});

describe("CalibrationLedger on the registry branch", () => {
  it("a new instance (restart, per-call service) sees the factor recorded by another", async () => {
    const { ledger } = setup();
    const first = ledger();
    await first.record(entry("1", 2, 4));
    await first.record(entry("2", 3, 6));
    await first.record(entry("3", 5, 10));

    const report = await ledger().report();

    expect(report).toEqual({ calibrated: true, factor: 2, samples: 3 });
  });

  it("below the threshold it is uncalibrated, with a caveat, and applies no factor", async () => {
    const { ledger } = setup();
    await ledger().record(entry("1", 2, 4));
    await ledger().record(entry("2", 3, 6));

    const report = await ledger().report();

    expect(report.calibrated).toBe(false);
    expect(report.factor).toBe(1);
    expect(report.samples).toBe(2);
    expect(report.caveat).toContain("3 needed");
  });

  it("completing the same task again replaces its record instead of counting it twice", async () => {
    const { fake, ledger } = setup();
    await ledger().record(entry("1", 2, 4));
    await ledger().record(entry("1", 2, 6));

    const rows = JSON.parse(fake.fileText(AGENT_REGISTRY_BRANCH, CALIBRATION_FILE) ?? "[]");
    expect(rows).toHaveLength(1);
    expect(rows[0].actualPoints).toBe(6);
  });

  it("keeps only the newest records of a project, and leaves other projects alone", () => {
    const at = "2026-12-16T00:00:00Z";
    const rows = [
      { ...entry("other", 1, 1, "P2"), completedAt: at },
      ...Array.from({ length: MAX_CALIBRATION_RECORDS_PER_PROJECT + 3 }, (_, i) => ({
        ...entry(`t${i}`, 1, 1),
        completedAt: at,
      })),
    ];

    const bounded = boundPerProject(rows);

    expect(bounded.filter((r) => r.projectId === "P1")).toHaveLength(
      MAX_CALIBRATION_RECORDS_PER_PROJECT
    );
    expect(bounded.some((r) => r.taskId === "t0")).toBe(false);
    expect(bounded.some((r) => r.taskId === "t3")).toBe(true);
    expect(bounded.some((r) => r.taskId === "other")).toBe(true);
  });

  it("a calibrated ledger shrinks sprint capacity by the factor and says so", async () => {
    const { ledger } = setup();
    const recorder = ledger();
    await recorder.record(entry("1", 2, 4));
    await recorder.record(entry("2", 3, 6));
    await recorder.record(entry("3", 5, 10));
    const team = [{ id: "a", name: "A", availability: 1 }];

    const calibrated = await new SprintCapacityAnalyzer(ledger()).calculateCapacity({
      velocity: 40,
      sprintDurationDays: 14,
      teamMembers: team,
    });
    const plain = await new SprintCapacityAnalyzer().calculateCapacity({
      velocity: 40,
      sprintDurationDays: 14,
      teamMembers: team,
    });

    expect(calibrated.totalPoints).toBe(20);
    expect(calibrated.calibration).toEqual({ calibrated: true, factor: 2, samples: 3 });
    expect(plain.totalPoints).toBe(40);
    expect(plain.calibration?.calibrated).toBe(false);
    expect(plain.calibration?.caveat).toBeDefined();
  });

  it("an unreadable history leaves planning uncalibrated with the reason, and is retried", async () => {
    let calls = 0;
    const ledger = new CalibrationLedger({
      read: async () => {
        calls++;
        if (calls === 1) throw new Error("502 bad gateway");
        return [];
      },
      append: async () => [],
    });

    const first = await ledger.report();
    expect(first.calibrated).toBe(false);
    expect(first.caveat).toContain("502 bad gateway");

    const second = await ledger.report();
    expect(second.caveat).not.toContain("502");
    expect(calls).toBe(2);
  });
});
