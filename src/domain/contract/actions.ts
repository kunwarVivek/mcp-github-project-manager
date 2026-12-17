import { z } from "zod";

/**
 * What a tool call does to the world. Drives read-only mode (`ActionPolicy`) and
 * approval prompts: a caller may execute `read` actions freely, `write` with care,
 * and must confirm `destructive` ones.
 */
export const ActionEffectSchema = z.enum(["read", "write", "destructive"]);
export type ActionEffect = z.infer<typeof ActionEffectSchema>;

/** A ready-to-send MCP tool call. `args` must validate against the tool's own schema. */
export const ToolCallSchema = z.object({
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

/** A recommended follow-up: the exact call to make, what it does, and why. */
export const NextActionSchema = ToolCallSchema.extend({
  effect: ActionEffectSchema,
  reason: z.string().min(1),
});
export type NextAction = z.infer<typeof NextActionSchema>;

export const ActionFailureSchema = z.object({
  target: z.string().min(1),
  reason: z.string().min(1),
});
export type ActionFailure = z.infer<typeof ActionFailureSchema>;

/**
 * Result of a mutating or stateful action (response contract v2).
 * `ok:false` always carries a stable `code`; `ok:true` never does.
 * `failures` lists per-target failures of a batch (a partial success is `ok:false`).
 */
export interface ActionOutcome<T = unknown> {
  ok: boolean;
  code?: string;
  state?: Record<string, unknown>;
  data?: T;
  failures?: ActionFailure[];
  nextActions: NextAction[];
  /** Envelope marker: this is the recorded outcome of an earlier call with the same `idempotencyKey`. */
  replayed?: boolean;
}

/** `replayed` is part of the envelope, so every outcome variant admits it (idempotent replay). */
const replayedField = z.boolean().optional();

export function actionOutcomeSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      ok: z.boolean(),
      code: z.string().min(1).optional(),
      state: z.record(z.string(), z.unknown()).optional(),
      data: data.optional(),
      failures: z.array(ActionFailureSchema).optional(),
      nextActions: z.array(NextActionSchema),
      replayed: replayedField,
    })
    .superRefine((v, ctx) => {
      if (v.ok && v.code !== undefined) {
        ctx.addIssue({ code: "custom", path: ["code"], message: "ok:true must not carry a code" });
      }
      if (!v.ok && v.code === undefined) {
        ctx.addIssue({ code: "custom", path: ["code"], message: "ok:false requires a code" });
      }
      if (v.ok && v.failures && v.failures.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["failures"],
          message: "ok:true must not list failures",
        });
      }
    });
}

/**
 * The refusal half of the result envelope: `ok:false` with a stable `code`,
 * optional `state`, per-target `failures` and the calls that recover. Every
 * action can answer it, whatever its success shape is, so a tool's published
 * output schema admits it next to each action's own output.
 */
export const ActionRefusalSchema = z.object({
  ok: z.literal(false),
  code: z.string().min(1),
  state: z.record(z.string(), z.unknown()).optional(),
  data: z.unknown().optional(),
  failures: z.array(ActionFailureSchema).optional(),
  nextActions: z.array(NextActionSchema),
  replayed: replayedField,
});

export function okOutcome<T>(
  data?: T,
  options: { state?: Record<string, unknown>; nextActions?: NextAction[] } = {}
): ActionOutcome<T> {
  return {
    ok: true,
    ...(data !== undefined ? { data } : {}),
    ...(options.state ? { state: options.state } : {}),
    nextActions: options.nextActions ?? [],
  };
}

export function failedOutcome<T = never>(
  code: string,
  options: {
    state?: Record<string, unknown>;
    failures?: ActionFailure[];
    data?: T;
    nextActions?: NextAction[];
  } = {}
): ActionOutcome<T> {
  return {
    ok: false,
    code,
    ...(options.data !== undefined ? { data: options.data } : {}),
    ...(options.state ? { state: options.state } : {}),
    ...(options.failures ? { failures: options.failures } : {}),
    nextActions: options.nextActions ?? [],
  };
}

/**
 * Outcome of a batch: ok only when every target succeeded; otherwise `ok:false`
 * with `code` and one failure per target (never a silent partial success).
 */
export function batchOutcome<T>(
  succeeded: T[],
  failures: ActionFailure[],
  partialCode = "PARTIAL_FAILURE",
  nextActions: NextAction[] = []
): ActionOutcome<{ succeeded: T[] }> {
  return failures.length === 0
    ? okOutcome({ succeeded }, { nextActions })
    : failedOutcome(partialCode, { data: { succeeded }, failures, nextActions });
}
