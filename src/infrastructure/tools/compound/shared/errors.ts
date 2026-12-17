import { type ActionOutcome, failedOutcome } from "../../../../domain/contract";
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
