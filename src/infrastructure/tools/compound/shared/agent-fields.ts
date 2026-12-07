import { z } from "zod";

export const agentIdSchema = z.string().min(1, "Agent ID is required");

export const reviewerIdSchema = z.string().min(1, "Reviewer ID is required");

export const projectIdSchema = z.string().min(1, "Project ID is required");

export const issueNumberSchema = z.number().int().positive("Issue number required");
