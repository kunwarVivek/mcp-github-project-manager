import type { ActionEffect } from "../../domain/contract/actions";
import { type ActionPolicy, ActionPolicySchema } from "../../domain/policy";

interface EffectSource {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** Per-action effects declared by the tool's specs. */
  actionEffects?: Readonly<Record<string, ActionEffect>>;
}

/**
 * What a call does to the world. Every action of a tool built from action specs
 * has a declared effect (`actionEffects`, from `defineAction`); an action it
 * does not declare is a `write`, so read-only mode refuses it rather than
 * letting it slip through. A tool without specs (`discover_tools`, the internal
 * granular tools) is classified by its annotations alone: `read` when
 * annotated read-only, `destructive` when annotated so, otherwise `write`.
 * Action names are never guessed from their spelling.
 */
export function classifyActionEffect(tool: EffectSource, action: string | undefined): ActionEffect {
  if (tool.actionEffects) return (action && tool.actionEffects[action]) || "write";
  if (tool.annotations?.readOnlyHint === true) return "read";
  return tool.annotations?.destructiveHint === true ? "destructive" : "write";
}

/**
 * Build the action policy from `MCP_READ_ONLY` / `MCP_DENY_ACTIONS`.
 * A malformed deny entry throws: a typo must not silently disable a guard.
 */
export function parseActionPolicy(readOnly: boolean, denyActions: string): ActionPolicy {
  const deny = denyActions
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const parsed = ActionPolicySchema.safeParse({ readOnly, deny });
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join("; ");
    throw new Error(
      `Invalid MCP_DENY_ACTIONS "${denyActions}": ${detail}. Use comma-separated "tool.action" or "tool.*" entries.`
    );
  }
  return parsed.data;
}
