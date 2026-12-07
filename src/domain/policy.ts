import { z } from "zod";
import type { ActionEffect } from "./contract/actions";
import { RepoAllowListSchema } from "./repo-ref";

/** `tool.action` or `tool.*`. */
const DenyPatternSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]*\.(?:[a-z][a-z0-9_]*|\*)$/,
    "deny entry must be 'tool.action' or 'tool.*'"
  );

/**
 * Server-side permission policy. `readOnly` refuses every action whose effect is
 * not `read`; `deny` refuses named actions regardless of effect.
 */
export const ActionPolicySchema = z.object({
  readOnly: z.boolean().default(false),
  deny: z.array(DenyPatternSchema).default([]),
});
export type ActionPolicy = z.infer<typeof ActionPolicySchema>;

export const DEFAULT_ACTION_POLICY: ActionPolicy = { readOnly: false, deny: [] };

/** Why the action is refused, or `undefined` when allowed. */
export function actionDenialReason(
  policy: ActionPolicy,
  tool: string,
  action: string,
  effect: ActionEffect
): string | undefined {
  if (policy.readOnly && effect !== "read") {
    return `read-only mode: ${tool}.${action} is a ${effect} action`;
  }
  const hit = policy.deny.find((entry) => entry === `${tool}.${action}` || entry === `${tool}.*`);
  if (hit !== undefined) return `denied by policy (${hit})`;
  return undefined;
}

export function isActionAllowed(
  policy: ActionPolicy,
  tool: string,
  action: string,
  effect: ActionEffect
): boolean {
  return actionDenialReason(policy, tool, action, effect) === undefined;
}

/** One staleness threshold (30 min) with per-agent-role overrides, in minutes. */
export const StalePolicySchema = z.object({
  defaultMinutes: z.number().positive().default(30),
  perRole: z.record(z.string(), z.number().positive()).default({}),
});
export type StalePolicy = z.infer<typeof StalePolicySchema>;

export const DEFAULT_STALE_POLICY: StalePolicy = { defaultMinutes: 30, perRole: {} };

export function staleMinutesFor(policy: StalePolicy, role: string | undefined): number {
  if (role === undefined) return policy.defaultMinutes;
  return policy.perRole[role] ?? policy.defaultMinutes;
}

/** Persisted as JSON on the `agent-registry` orphan branch (sha compare-and-swap). */
export const OpsPolicyDocumentSchema = z.object({
  version: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }),
  actionPolicy: ActionPolicySchema,
  stale: StalePolicySchema,
  repoAllowList: RepoAllowListSchema.default([]),
});
export type OpsPolicyDocument = z.infer<typeof OpsPolicyDocumentSchema>;

export function defaultOpsPolicyDocument(now: Date): OpsPolicyDocument {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    actionPolicy: { ...DEFAULT_ACTION_POLICY },
    stale: { ...DEFAULT_STALE_POLICY },
    repoAllowList: [],
  };
}
