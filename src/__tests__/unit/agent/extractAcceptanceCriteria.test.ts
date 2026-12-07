import { describe, expect, it } from "vitest";
import { extractAcceptanceCriteria } from "../../../services/agent/AgentContextService";

describe("extractAcceptanceCriteria", () => {
  it("lists exactly the checklist items, not the prose or footer that follows them", () => {
    const body = [
      "Validate refund requests.",
      "",
      "## Acceptance Criteria",
      "- [ ] Over-limit refunds are rejected",
      "- [x] Replaying a key never refunds twice",
      "",
      "Seed run: 20261207 (journey worker-loop)",
    ].join("\n");

    expect(extractAcceptanceCriteria(body)).toEqual([
      "Over-limit refunds are rejected",
      "Replaying a key never refunds twice",
    ]);
  });

  it("reads numbered and starred items", () => {
    const body = "### Acceptance criteria\n1. First\n2) Second\n* Third\n\nNote: see design doc";
    expect(extractAcceptanceCriteria(body)).toEqual(["First", "Second", "Third"]);
  });

  it("keeps plain lines when the section has no list at all", () => {
    const body =
      "## Acceptance Criteria\nIt works offline\nIt syncs on reconnect\n\n## Notes\nignored";
    expect(extractAcceptanceCriteria(body)).toEqual(["It works offline", "It syncs on reconnect"]);
  });

  it("falls back to checkboxes anywhere when there is no heading", () => {
    expect(extractAcceptanceCriteria("Intro\n- [ ] One\n- [ ] Two")).toEqual(["One", "Two"]);
  });
});
