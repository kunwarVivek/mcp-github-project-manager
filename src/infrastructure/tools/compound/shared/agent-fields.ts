import { z } from "zod";

export const agentIdSchema = z.string().min(1, "Agent ID is required");

export const reviewerIdSchema = z.string().min(1, "Reviewer ID is required");

export const projectIdSchema = z.string().min(1, "Project ID is required");

export const issueNumberSchema = z.number().int().positive("Issue number required");

/** Canonical task id: the GitHub issue NUMBER as a digit string ("42"); "issue-42" and "#42" are rejected. */
export const taskIdSchema = z
  .string()
  .regex(/^[1-9]\d{0,14}$/, 'taskId must be the issue number as a digit string, e.g. "42"')
  .describe('Task id: the GitHub issue number as a digit string, e.g. "42"');
