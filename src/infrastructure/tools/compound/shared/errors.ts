import { type ActionOutcome, failedOutcome, type NextAction } from "../../../../domain/contract";
import { refusalOf } from "../../../../services/utils/refusal";

/**
 * Fail with a consistent, field-level message when an action's required
 * argument is missing. The compound schemas keep every field optional (one flat
 * object covers all actions), so each action checks what it needs.
 */
export function need<T>(
  value: T | undefined | null,
  field: string,
  tool: string,
  action: string
): T {
  if (value === undefined || value === null) {
    throw new Error(`${field} is required for ${tool} ${action}`);
  }
  return value;
}

/** The stable code an action answers with for a known refusal, and what to do about it. */
export interface NamedRefusal {
  code: string;
  hint: string;
}

/**
 * Runs `fn`; when it fails with a business refusal the action names (a missing
 * target, a duplicate), answers `ok:false` with that stable `code`, GitHub's
 * explanation and the hint. Every other failure is rethrown for the dispatcher
 * to type.
 */
export async function refusable<T>(
  fn: () => Promise<T>,
  named: {
    NOT_FOUND?: NamedRefusal;
    ALREADY_EXISTS?: NamedRefusal;
    VALIDATION_FAILED?: NamedRefusal;
  }
): Promise<T | ActionOutcome<never>> {
  try {
    return await fn();
  } catch (error) {
    const refusal = refusalOf(error);
    const mapped =
      refusal?.code === "NOT_FOUND"
        ? named.NOT_FOUND
        : refusal?.code === "ALREADY_EXISTS"
          ? named.ALREADY_EXISTS
          : refusal?.code === "VALIDATION_FAILED"
            ? named.VALIDATION_FAILED
            : undefined;
    if (!refusal || !mapped) throw error;
    return failedOutcome(mapped.code, { state: { message: refusal.message, hint: mapped.hint } });
  }
}

/** Throws a consistent error for unrecognised actions. */
export function unknownAction(tool: string, action: string): never {
  throw new Error(`Unknown ${tool} action: ${action}`);
}

/**
 * What to tell a caller whose id matched nothing: the hint (naming the id when known) and a
 * `discover_tools` next action. The one NOT_FOUND text shared by the dispatcher and the executors.
 */
export function notFoundGuidance(
  toolName: string,
  id?: string | number
): { hint: string; nextActions: NextAction[] } {
  const named =
    id === undefined ? "The id you passed matches nothing" : `Nothing matches id "${id}"`;
  return {
    hint: `${named}: it may be misspelled, deleted, or in another repository or project. List the resource to find a valid id, then retry.`,
    nextActions: [
      {
        tool: "discover_tools",
        args: { tool: toolName },
        effect: "read",
        reason: "Find the action that lists this resource and its valid ids.",
      },
    ],
  };
}

/**
 * A failed attempt as an `ok:false` outcome. A NOT_FOUND carries the same `state.hint` and
 * `nextActions` the dispatcher gives an unknown id elsewhere (ADR-007), so a missing target is
 * recoverable from every tool. `id` is the missing target, named in the hint.
 */
export function refusedOutcome(
  result: { code: string; message: string },
  tool: string,
  id?: string | number,
  nextActions: NextAction[] = []
): ActionOutcome<never> {
  if (result.code !== "NOT_FOUND") {
    return failedOutcome(result.code, { state: { message: result.message }, nextActions });
  }
  const guidance = notFoundGuidance(tool, id);
  return failedOutcome(result.code, {
    state: { message: result.message, hint: guidance.hint },
    nextActions: [...nextActions, ...guidance.nextActions],
  });
}
