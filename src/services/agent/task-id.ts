import type { TaskRefusalCode } from "../../domain/agent-orchestration-types";

/**
 * Canonical task id: the GitHub issue NUMBER as a digit string ("42").
 * Anything else ("issue-42", "#42", "042") is rejected, never normalised.
 */
export function parseTaskId(taskId: string | undefined): number | undefined {
  return taskId !== undefined && /^[1-9]\d{0,14}$/.test(taskId) ? Number(taskId) : undefined;
}

export function invalidTaskId(taskId: string): {
  success: false;
  code: TaskRefusalCode;
  message: string;
} {
  return {
    success: false,
    code: "INVALID_TASK_ID",
    message: `Invalid task id "${taskId}": a task id is the GitHub issue number as a digit string, e.g. "42".`,
  };
}
