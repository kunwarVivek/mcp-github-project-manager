import { describe, expect, it } from "vitest";
import type { SeedClient } from "../../../../scripts/seed/runtime/client";
import { sweep } from "../../../../scripts/seed/runtime/sweep";

type Call = { tool: string; args: Record<string, unknown> };

/** A repository as the product's list actions answer it; every write is only recorded. */
function fakeClient(lists: Record<string, Array<Record<string, unknown>>>) {
  const calls: Call[] = [];
  const client = {
    scoped: () => client,
    call: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      const key = args.labels === undefined ? `${tool}/${args.action}` : `${tool}/labelled`;
      const items = lists[key];
      return { tool, action: String(args.action), ms: 0, data: items ? { items } : undefined };
    },
  };
  return { client: client as unknown as SeedClient, calls };
}

const NOW = Date.parse("2026-12-17T12:00:00Z");
const DAY = 86_400_000;

describe("sweep", () => {
  it("finds an old run's milestones and its open issues whose run label is already gone, never a young run's", async () => {
    const { client, calls } = fakeClient({
      "manage_milestones/list": [
        { number: 25, title: "Instant Refunds MVP (API) [20261207-074710]" },
        { number: 164, title: "Tight release [20261217-113817]" },
        { number: 7, title: "Team milestone" },
      ],
      "manage_labels/list": [{ name: "seed:20261207-074710" }],
      "manage_issues/labelled": [{ number: 40, title: "Labelled [20261207-074710]" }],
      "manage_issues/list": [
        { number: 40, title: "Labelled [20261207-074710]" },
        { number: 41, title: "Lost its label [20261207-075254]" },
        { number: 90, title: "Live run [20261217-113817]" },
        { number: 3, title: "A team issue" },
      ],
    });

    // A dry run: deleting the label goes to GitHub's REST API directly.
    const report = await sweep(client, {
      owner: "o",
      repo: "r",
      olderThanMs: DAY,
      apply: false,
      now: NOW,
    });

    expect(report.found.map((f) => `${f.kind} ${f.id}`).sort()).toEqual(
      ["issue #40", "issue #41", "label seed:20261207-074710", "milestone #25"].sort()
    );
    expect(calls.some((c) => c.args.action === "delete" || c.args.action === "update")).toBe(false);
  });

  it("deletes an old milestone after its preview and closes an old run's issue once", async () => {
    const { client, calls } = fakeClient({
      "manage_milestones/list": [{ number: 25, title: "MVP [20261207-074710]" }],
      "manage_issues/list": [{ number: 41, title: "Lost its label [20261207-075254]" }],
    });

    const report = await sweep(client, {
      owner: "o",
      repo: "r",
      olderThanMs: DAY,
      apply: true,
      now: NOW,
    });

    expect(report.failed).toBe(0);
    expect(
      calls
        .filter((c) => c.args.action === "delete" || c.args.action === "update")
        .map((c) => c.args)
    ).toEqual([
      { action: "update", issueId: "41", status: "closed" },
      { action: "delete", milestoneId: "25", dryRun: true },
      { action: "delete", milestoneId: "25" },
    ]);
  });
});
