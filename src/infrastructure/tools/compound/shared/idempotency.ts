import { type ActionOutcome, okOutcome } from "../../../../domain/contract";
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
  // An outcome's created object is its `data`; the envelope carries no identity.
  const envelope = value as { nextActions?: unknown; data?: unknown };
  const source = (
    Array.isArray(envelope.nextActions) && envelope.data && typeof envelope.data === "object"
      ? envelope.data
      : value
  ) as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of ["id", "number", "title", "name", "url", "success", "message"]) {
    if (source[key] !== undefined) summary[key] = source[key];
  }
  return summary;
}

/**
 * Run an action once per `idempotencyKey`. Only creates registered in
 * `isIdempotentCreate` honour the key; for every other action the key is
 * ignored. A replay returns the original outcome flagged `replayed: true` (an
 * envelope field every outcome admits), or — when only the audit summary
 * survived — an `ok:true` outcome carrying that summary in `state.summary`
 * (the summary is not the action's full data, so it is not `data`).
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
  if (outcome.value !== undefined) return { ...(outcome.value as ActionOutcome), replayed: true };
  return {
    ...okOutcome(undefined, {
      state: outcome.summary !== undefined ? { summary: outcome.summary } : {},
    }),
    replayed: true,
  };
}
