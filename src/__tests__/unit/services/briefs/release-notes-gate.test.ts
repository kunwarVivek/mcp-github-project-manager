import { describe, expect, it } from "vitest";
import { type ReleaseReadinessBrief, ReleaseReadinessSchema } from "../../../../domain/briefs";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import { BriefService } from "../../../../services/briefs/BriefService";
import type { ReleaseNotesRef, ReleaseSource } from "../../../../services/briefs/types";

const NOW = new Date("2026-12-07T12:00:00Z");

function cleanBoard(over: Partial<ProjectSnapshot["meta"]["truncation"]> = {}): ProjectSnapshot {
  return ProjectSnapshotSchema.parse({
    meta: {
      projectId: "PVT_1",
      title: "P",
      repo: { owner: "o", repo: "r" },
      takenAt: NOW.toISOString(),
      graphqlCost: 1,
      pages: 1,
      truncation: { notes: [], ...over },
      totals: { items: 0, pullRequests: 0, milestones: 1 },
    },
    items: [],
    milestones: [{ number: 1, title: "v1.2.0", state: "open", openIssues: 0, closedIssues: 3 }],
    iterations: [],
    pullRequests: [],
    agents: [],
    platform: { claimDrift: {} },
  });
}

const release = (over: Partial<ReleaseNotesRef> = {}): ReleaseNotesRef => ({
  id: 7,
  tagName: "v1.2.0",
  name: "Version 1.2.0",
  body: "## Changes\n- things",
  draft: false,
  ...over,
});

function brief(releases: ReleaseSource, snapshot = cleanBoard()) {
  return new BriefService({
    snapshots: { take: async () => snapshot },
    now: () => NOW,
    releases,
  }).releaseReadiness("PVT_1", 1);
}

const gate = (b: ReleaseReadinessBrief, name: string) =>
  b.readiness.gates?.find((g) => g.gate === name);

describe("release readiness notes gate", () => {
  it("blocks on an empty or whitespace body and names the release", async () => {
    const b = await brief({ recent: async () => [release({ body: "  \n " })] });
    expect(b.readiness.verdict).toBe("blocked");
    expect(b.readiness.blocking).toMatchObject([{ kind: "missing_notes", ref: "release:v1.2.0" }]);
    expect(b.readiness.blocking[0]?.reason).toContain("v1.2.0");
    expect(gate(b, "notes")).toMatchObject({ status: "fail" });
    expect(gate(b, "scope")?.status).toBe("pass");
    expect(ReleaseReadinessSchema.safeParse(b.readiness).success).toBe(true);
  });

  it("passes when the matching release has notes", async () => {
    const b = await brief({
      recent: async () => [release({ tagName: "v0.9.0", name: "old", body: "" }), release()],
    });
    expect(b.readiness.verdict).toBe("ready");
    expect(gate(b, "notes")?.status).toBe("pass");
  });

  it("falls back to the newest draft when no release matches the milestone", async () => {
    const b = await brief({
      recent: async () => [
        release({ id: 1, tagName: "v0.1.0", name: "old", body: "x" }),
        release({ id: 2, tagName: "next", name: "next", draft: true, body: "" }),
      ],
    });
    expect(b.readiness.blocking).toMatchObject([{ kind: "missing_notes", ref: "release:next" }]);
  });

  it("fails with a no-release blocker when none exists for the milestone", async () => {
    const b = await brief({ recent: async () => [release({ tagName: "v0.1.0", name: "old" })] });
    expect(b.readiness.verdict).toBe("blocked");
    expect(b.readiness.blocking).toMatchObject([{ kind: "missing_notes", ref: "milestone:1" }]);
    expect(b.readiness.blocking[0]?.reason).toMatch(/No release exists/);
  });

  it("is unknown, never red, when the releases cannot be read", async () => {
    const b = await brief({
      recent: async () => {
        throw new Error("rate limited");
      },
    });
    expect(b.readiness.verdict).toBe("unknown");
    expect(b.readiness.blocking).toEqual([]);
    expect(gate(b, "notes")?.status).toBe("unknown");
    expect(gate(b, "scope")?.status).toBe("pass");
    expect(b.caveats.join(" ")).toMatch(/rate limited/);
  });

  it("a capped snapshot leaves the notes gate decided by the release read", async () => {
    const b = await brief({ recent: async () => [release()] }, cleanBoard({ items: true }));
    expect(gate(b, "notes")?.status).toBe("pass");
    expect(gate(b, "scope")?.status).toBe("unknown");
    expect(b.readiness.verdict).toBe("unknown");
  });
});
