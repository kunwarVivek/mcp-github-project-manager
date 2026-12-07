import type { ActionEffect } from "../../domain/contract/actions";
import { type ActionPolicy, ActionPolicySchema } from "../../domain/policy";

/** Actions that only read. */
const READ_ACTION = /^(get|list|search|find|check|describe|health|replay|validate|calculate)(_|$)/;

/** Actions that remove or irreversibly change state. */
const DESTRUCTIVE_ACTION = /^(delete|remove|deregister|cancel|purge|reset|cleanup|merge)(_|$)/;

interface EffectSource {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** Per-action effects declared by the tool's specs. */
  actionEffects?: Readonly<Record<string, ActionEffect>>;
}

/**
 * What a call does to the world. A tool built from action specs declares the
 * effect of each action (`actionEffects`); an action it does not declare is a
 * `write`, so it is refused by read-only mode rather than slipping through.
 */
export function classifyActionEffect(tool: EffectSource, action: string | undefined): ActionEffect {
  if (tool.actionEffects) return (action && tool.actionEffects[action]) || "write";
  // W3b: delete this fallback, READ_ACTION and DESTRUCTIVE_ACTION once every
  // compound tool is built from action specs. Until then, tools without specs get an
  // effect from annotations and the action name: a tool annotated read-only is
  // `read`; a granular tool (no action) is `destructive` only when annotated so;
  // anything not recognisably a read is a `write`.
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
