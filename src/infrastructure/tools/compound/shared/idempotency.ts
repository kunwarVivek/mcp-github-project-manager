import {
  fingerprintOf,
  getIdempotencyStore,
  isIdempotentCreate,
} from "../../../idempotency/IdempotencyStore";

/**
 * Pick the identifying fields of a created object for the idempotency log, so
 * a replay answers with a summary of what the first call produced.
 */
function describeCreated(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of ["id", "number", "title", "name", "url", "success", "message"]) {
    if (source[key] !== undefined) summary[key] = source[key];
  }
  return summary;
}

/**
 * Run an action once per `idempotencyKey`. Only creates registered in
 * `isIdempotentCreate` honour the key; for every other action the key is
 * ignored. A replay returns the original result flagged `replayed: true`, or —
 * when the result was only recovered from the audit log — its summary.
 * Reusing a key with different arguments throws `IdempotencyConflictError`.
 */
export async function withIdempotency<A extends { action: string; idempotencyKey?: string }>(
  tool: string,
  args: A,
  run: (args: Omit<A, "idempotencyKey">) => Promise<unknown>
): Promise<unknown> {
  const { idempotencyKey, ...rest } = args;
  if (idempotencyKey === undefined || !isIdempotentCreate(tool, args.action)) {
    return run(rest);
  }
  const outcome = await getIdempotencyStore().run(
    idempotencyKey,
    fingerprintOf(tool, args.action, args),
    () => run(rest),
    describeCreated
  );
  if (!outcome.replayed) return outcome.value;
  if (outcome.value && typeof outcome.value === "object" && !Array.isArray(outcome.value)) {
    return { ...outcome.value, replayed: true };
  }
  return {
    replayed: true,
    ...(outcome.value !== undefined ? { result: outcome.value } : {}),
    ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
  };
}
