import { REJECTION_MARKER } from "./rework";

/** Heading of the comment `submit_for_review` leaves on an issue: the work was handed over for a verdict. */
export const SUBMISSION_MARKER = "## Agent Work Submitted for Review";

/** Heading of the comment `complete_task` leaves on an issue: the work was handed over as done. */
export const COMPLETION_MARKER = "## Agent Work Completed";

/** The line both hand-over comments name their agent on: `**Agent:** <name> (`<agentId>`)`. */
const AGENT_LINE = /^\*\*Agent:\*\* .*\(`([^`\n]+)`\)[ \t]*$/m;

/**
 * The agent that delivered an issue, read from its comments (oldest first): the one named by the
 * newest hand-over comment. Approving does not move the credit. A rejection newer than the last
 * hand-over sent the work back, so nobody delivered it; `undefined` also when no comment says.
 *
 * Handing work over clears the board claim and approving (or completing) it clears the agent's
 * current task, so once an issue is closed these comments are the only record of who did the work.
 */
export function deliveringAgent(bodies: readonly string[]): string | undefined {
  for (let i = bodies.length - 1; i >= 0; i--) {
    const body = bodies[i] as string;
    if (body.includes(REJECTION_MARKER)) return undefined;
    if (body.includes(SUBMISSION_MARKER) || body.includes(COMPLETION_MARKER)) {
      return AGENT_LINE.exec(body)?.[1];
    }
  }
  return undefined;
}
