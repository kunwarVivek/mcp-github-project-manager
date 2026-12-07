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

/** Throws a consistent error for unrecognised actions. */
export function unknownAction(tool: string, action: string): never {
  throw new Error(`Unknown ${tool} action: ${action}`);
}
