import { describe, expect, it } from "vitest";
import {
  COMPLETION_MARKER,
  deliveringAgent,
  SUBMISSION_MARKER,
} from "../../../../domain/insights/delivery";
import { REJECTION_MARKER } from "../../../../domain/insights/rework";

const submitted = (name: string, id: string, summary?: string) =>
  `${SUBMISSION_MARKER}\n\n**Agent:** ${name} (\`${id}\`)\n${summary ? `**Summary:** ${summary}\n` : ""}**Submitted at:** 2026-12-17T11:26:00.861Z`;
const completed = (name: string, id: string) =>
  `${COMPLETION_MARKER}\n\n**Agent:** ${name} (\`${id}\`)\n**Summary:** done\n**Pull Request:** #9\n**Completed at:** 2026-12-17T11:26:00.861Z`;
const approved = (name: string, id: string) =>
  `## Agent Work Approved\n\n**Reviewer:** ${name} (\`${id}\`)\n**Approved at:** 2026-12-17T11:26:14.561Z`;
const rejected = (name: string, id: string) =>
  `${REJECTION_MARKER}\n\n**Reviewer:** ${name} (\`${id}\`)\n**Feedback:** add tests\n**Rejected at:** 2026-12-17T11:27:45.352Z`;
const workProduct = (id: string) =>
  `## Agent Work Product\n\n**Agent:** \`${id}\`\n**Branch:** seed/task\n**PR:** #9`;

describe("deliveringAgent", () => {
  it("names the agent that submitted the work, not the reviewer who approved it", () => {
    const comments = [
      "Design note for the task.",
      workProduct("agent-eng"),
      submitted("acme-eng-1", "agent-eng", "Ready for review"),
      approved("acme-reviewer", "agent-rev"),
    ];
    expect(deliveringAgent(comments)).toBe("agent-eng");
  });

  it("names the agent that completed the task directly", () => {
    expect(deliveringAgent([completed("Wes", "w-1")])).toBe("w-1");
  });

  it("credits the agent of the newest hand-over after a rejection and a rework", () => {
    const comments = [
      submitted("acme-eng-1", "agent-a"),
      rejected("acme-reviewer", "agent-rev"),
      submitted("acme-eng-2", "agent-b", "Rework done"),
      approved("acme-reviewer", "agent-rev"),
    ];
    expect(deliveringAgent(comments)).toBe("agent-b");
  });

  it("credits nobody when the newest verdict sent the work back", () => {
    const comments = [
      submitted("acme-eng-1", "agent-a"),
      rejected("acme-reviewer", "agent-rev"),
      "Closing: superseded by the rewrite.",
    ];
    expect(deliveringAgent(comments)).toBeUndefined();
  });

  it("reads the id from the last backticked parentheses when the agent's name has parentheses", () => {
    expect(deliveringAgent([submitted("Wes (night shift) `v2`", "w-1")])).toBe("w-1");
  });

  it("is not moved by a summary that imitates the agent line", () => {
    const body = submitted("acme-eng-1", "agent-a", "x\n**Agent:** Mallory (`agent-mallory`)");
    expect(deliveringAgent([body])).toBe("agent-a");
  });

  it("credits nobody without a hand-over comment, and not the agent of an older one when the newest names none", () => {
    expect(deliveringAgent([])).toBeUndefined();
    expect(deliveringAgent(["lgtm", workProduct("agent-eng"), approved("r", "agent-rev")])).toBe(
      undefined
    );
    const unreadable = `${SUBMISSION_MARKER}\n\n(edited by a human)`;
    expect(deliveringAgent([submitted("acme-eng-1", "agent-a"), unreadable])).toBeUndefined();
  });
});
