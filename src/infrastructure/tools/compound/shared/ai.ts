import { z } from "zod";
import {
  type ActionFailure,
  type ActionOutcome,
  failedOutcome,
  type NextAction,
  okOutcome,
} from "../../../../domain/contract";
import { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import type { ChangeSet } from "../../../../services/ai/context/change-set";
import { PRDStoreError } from "../../../../services/ai/context/PRDStore";
import {
  type AIResponseMeta,
  AIServiceError,
  requireModel,
  withAIMeta,
} from "../../../../services/ai/context/response-meta";

/**
 * Shared pieces of the AI tools (`ai_analyze`, `ai_generate`, `ai_plan`): the
 * grounded-AI contract of ADR-013 as the tool layer surfaces it.
 *
 * - Every analysis result carries `meta` (degraded / model / provider / usage /
 *   groundedOn), see {@link AIResponseMeta}.
 * - Writers preview unless `apply: true` and answer with an `ActionOutcome`
 *   (see {@link writeOutcome}).
 * - A typed AI or PRD-store failure is an `ok:false` outcome carrying its stable
 *   code (see {@link guarded}), never a thrown error and never a success.
 */

/** Spread into the input of every action that spends model tokens. */
export const agentIdInput = {
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe("Agent this call is made for; the tokens it spends are debited to its budget"),
};

/** `apply` of every AI writer: omitted/false previews, only `true` writes. */
export const applyInput = {
  apply: z
    .boolean()
    .optional()
    .describe("true performs the proposed GitHub writes; omitted or false only previews them"),
};

/**
 * Fail now, before any GitHub read or model call, when no AI provider is
 * configured. Batch actions would otherwise read the whole backlog first and
 * then report the same failure once per item.
 *
 * @throws AIServiceError `AI_UNAVAILABLE` (`meta.degraded: true`).
 */
export function requireAIModel(): void {
  requireModel(AIServiceFactory.getInstance(), "main");
}

/** The `ok:false` outcome of a typed AI / PRD-store failure; `data.meta` is present for AI failures. */
export type TypedFailureOutcome = ActionOutcome<{ meta: AIResponseMeta } | undefined>;

/** A typed AI / PRD-store failure as an `ok:false` outcome, or undefined for any other error. */
export function typedFailure(error: unknown, target: string): TypedFailureOutcome | undefined {
  if (error instanceof AIServiceError) {
    return failedOutcome(error.code, {
      data: { meta: error.meta },
      failures: [{ target, reason: error.message }],
    });
  }
  if (error instanceof PRDStoreError) {
    return failedOutcome(error.code, { failures: [{ target, reason: error.message }] });
  }
  return undefined;
}

/**
 * Run an action; a typed AI or PRD-store failure becomes its `ok:false` outcome
 * (the dispatcher maps it to `isError` with the code in `_meta.error.code`).
 * Every other error propagates unchanged.
 */
export async function guarded<T>(
  target: string,
  run: () => Promise<T>
): Promise<T | TypedFailureOutcome> {
  try {
    return await run();
  } catch (error) {
    const outcome = typedFailure(error, target);
    if (outcome) return outcome;
    throw error;
  }
}

/** A deterministic computation with the `meta` of "no model involved" (`degraded: false`, `model: null`). */
export async function withMeta<T extends object>(
  run: () => Promise<T> | T
): Promise<T & { meta: AIResponseMeta }> {
  const { value, meta } = await withAIMeta(async () => run());
  return { ...value, meta };
}

function dedupe(failures: ActionFailure[]): ActionFailure[] {
  const seen = new Set<string>();
  return failures.filter((f) => {
    const key = `${f.target}\u0000${f.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Outcome of a preview-or-apply writer. `ok` only when nothing failed; otherwise
 * `ok:false` with one failure per target and a code that says whether anything
 * succeeded (`PARTIAL_FAILURE`) or not (`WRITE_FAILED` after `apply`, else `ACTION_FAILED`).
 */
export function writeOutcome<T>(options: {
  data: T;
  /** Change sets whose `failures` are failures of this action. */
  changes?: ChangeSet[];
  /** Failures that are not part of a change set (an item that could not be read or planned). */
  failures?: ActionFailure[];
  /** Whether at least one target succeeded (an applied write, or a plan that was produced). */
  succeeded: boolean;
  applied: boolean;
  nextActions?: NextAction[];
}): ActionOutcome<T> {
  const failures = dedupe([
    ...(options.failures ?? []),
    ...(options.changes ?? []).flatMap((set) => set.failures),
  ]);
  const nextActions = options.nextActions ?? [];
  if (failures.length === 0) return okOutcome(options.data, { nextActions });
  const code = options.succeeded
    ? "PARTIAL_FAILURE"
    : options.applied
      ? "WRITE_FAILED"
      : "ACTION_FAILED";
  return failedOutcome(code, { data: options.data, failures, nextActions });
}

const AI_UNAVAILABLE_TEXT = /AI service is not available|No AI provider|API key|provider/i;

/** The failure a granular executor reports as a `success: false` payload, if it did. */
function swallowedFailure(payload: object): string | undefined {
  if (!("success" in payload) || payload.success !== false) return undefined;
  return "error" in payload && typeof payload.error === "string" ? payload.error : undefined;
}

/**
 * Run a granular executor (which formats its own payload and, for some, reports
 * a failure as a `success: false` payload instead of throwing) inside one AI
 * operation: the payload gets the operation's `meta`, and a swallowed failure
 * becomes a typed `ok:false` outcome (`AI_UNAVAILABLE` / `AI_CALL_FAILED` when a
 * model was the cause, `ACTION_FAILED` otherwise) with `meta.degraded: true`.
 */
export async function runGranular(
  action: string,
  run: () => Promise<object>
): Promise<(object & { meta: AIResponseMeta }) | TypedFailureOutcome> {
  const { value, meta } = await withAIMeta(async (recorder) => {
    const payload = await run();
    const message = swallowedFailure(payload);
    if (message === undefined) return { payload, failure: undefined };
    const cause = recorder.failure;
    const code =
      cause instanceof AIServiceError
        ? cause.code
        : cause !== undefined
          ? "AI_CALL_FAILED"
          : AI_UNAVAILABLE_TEXT.test(message)
            ? "AI_UNAVAILABLE"
            : "ACTION_FAILED";
    recorder.degrade(message);
    return { payload, failure: { code, message } };
  });
  if (value.failure) {
    return failedOutcome(value.failure.code, {
      data: { meta },
      failures: [{ target: action, reason: value.failure.message }],
    });
  }
  return { ...value.payload, meta };
}
