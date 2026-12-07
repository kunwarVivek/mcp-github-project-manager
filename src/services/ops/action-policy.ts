import type { ActionEffect } from "../../domain/contract/actions";
import { type ActionPolicy, ActionPolicySchema } from "../../domain/policy";

/** Actions that only read. */
const READ_ACTION = /^(get|list|search|find|check|describe|health|replay|validate|calculate)(_|$)/;

/** Actions that remove or irreversibly change state. */
const DESTRUCTIVE_ACTION = /^(delete|remove|deregister|cancel|purge|reset|cleanup|merge)(_|$)/;

interface EffectSource {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/**
 * What a call does to the world, from the tool's annotations and the action name.
 * Anything not recognisably a read is a write, so an unknown action is refused
 * by read-only mode rather than slipping through.
 *
 * A tool annotated read-only is always `read`. A tool without an `action` field
 * (a granular tool) is `destructive` only when its annotations say so.
 */
export function classifyActionEffect(tool: EffectSource, action: string | undefined): ActionEffect {
  if (tool.annotations?.readOnlyHint === true) return "read";
  if (action === undefined)
    return tool.annotations?.destructiveHint === true ? "destructive" : "write";
  if (READ_ACTION.test(action)) return "read";
  return DESTRUCTIVE_ACTION.test(action) ? "destructive" : "write";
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
