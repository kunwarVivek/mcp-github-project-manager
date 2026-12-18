import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fingerprintOf,
  getIdempotencyStore,
  IdempotencyStore,
} from "../../../../../../infrastructure/idempotency/IdempotencyStore";
import { createMutationAuditLog } from "../../../../../../infrastructure/observability/MutationAuditLog";
import {
  executeManageIssues,
  executeManageMilestones,
} from "../../../../../../infrastructure/tools/compound/tools";
import { outputViolations } from "../../../../../helpers/outputContract";

const createMilestone = vi.fn();
const createIssueWithOutcome = vi.fn();

vi.mock("../../../../../../container", () => ({
  createProjectManagementService: vi.fn(() => ({
    milestones: { createMilestone },
    issues: { createIssueWithOutcome },
  })),
}));

let keySeed = 0;
const freshKey = () => `replay-key-${process.pid}-${++keySeed}`;

const milestone = {
  id: "M_1",
  number: 7,
  title: "Launch",
  description: "",
  status: "active",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  url: "https://github.com/o/r/milestone/7",
};
const issue = {
  id: "I_1",
  number: 1,
  title: "T",
  description: "",
  status: "open",
  labels: [],
  assignees: [],
  url: "https://github.com/o/r/issues/1",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

/** A result as the server sends it: JSON round-tripped, then checked against the full contract. */
const violations = (tool: string, result: unknown) =>
  outputViolations(tool, JSON.parse(JSON.stringify(result)));

describe("idempotent replay is part of the output contract", () => {
  beforeEach(() => {
    createMilestone.mockReset().mockResolvedValue(milestone);
    createIssueWithOutcome.mockReset().mockResolvedValue({ issue });
  });

  it("manage_milestones.create replays the original outcome with replayed:true and satisfies the contract", async () => {
    const args = { action: "create", title: "Launch", idempotencyKey: freshKey() } as const;
    const first = await executeManageMilestones(args);
    const second = await executeManageMilestones(args);

    expect(createMilestone).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveProperty("replayed");
    expect(second).toMatchObject({ ok: true, data: milestone, replayed: true });
    expect(await violations("manage_milestones", first)).toEqual([]);
    expect(await violations("manage_milestones", second)).toEqual([]);
  });

  it("manage_issues.create replays the original outcome with replayed:true and satisfies the contract", async () => {
    const args = { action: "create", title: "T", idempotencyKey: freshKey() } as const;
    const first = await executeManageIssues(args);
    const second = await executeManageIssues(args);

    expect(createIssueWithOutcome).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ ok: true, data: issue, replayed: true });
    expect(await violations("manage_issues", first)).toEqual([]);
    expect(await violations("manage_issues", second)).toEqual([]);
  });

  it("a replay recovered only from the audit summary is a valid ok:true outcome carrying the summary", async () => {
    const key = freshKey();
    const args = { action: "create", title: "Launch", idempotencyKey: key } as const;
    const dir = mkdtempSync(join(tmpdir(), "idem-"));
    const log = join(dir, "audit.jsonl");
    const audit = createMutationAuditLog({ enabled: true, path: log });
    // Write side: a store wired to the audit log records the keyed create it ran.
    await new IdempotencyStore({ audit }).run(
      key,
      fingerprintOf("manage_milestones", "create", args),
      async () => ({ id: "M_1" }),
      () => ({ id: "M_1", number: 7, title: "Launch" })
    );
    await audit.flush();
    await audit.close();
    // Restart: the process-wide store has never seen the key; restore it from the log.
    expect(await getIdempotencyStore().hydrateFromAuditLog(log)).toBe(1);

    const replay = await executeManageMilestones(args);

    expect(createMilestone).not.toHaveBeenCalled();
    expect(replay).toMatchObject({
      ok: true,
      replayed: true,
      nextActions: [],
      state: { summary: { id: "M_1", number: 7, title: "Launch" } },
    });
    expect(await violations("manage_milestones", replay)).toEqual([]);
  });
});
