import { AsyncLocalStorage } from "node:async_hooks";
import { type EmbeddingModel, generateText, type LanguageModel } from "ai";
import { z } from "zod";

/**
 * Response metadata of every AI service result (ADR-013 follow-up, bead e80.8).
 *
 * A caller must be able to tell, from the result alone, whether the answer came
 * from a model or from a heuristic fallback (`degraded`), which model produced
 * it, what it cost, and which real project data the prompt was grounded on.
 */

export const GROUNDING_SOURCES = [
  "sprint",
  "backlog",
  "issues",
  "labels",
  "milestones",
  "project",
  "prd",
] as const;
export type GroundingSourceKind = (typeof GROUNDING_SOURCES)[number];

/** One piece of real project data that was put into a prompt. */
export const GroundingSourceSchema = z.object({
  source: z.enum(GROUNDING_SOURCES),
  /** What was read: a sprint title, a project id, an issue number list. */
  ref: z.string().optional(),
  /** How many items were included in the prompt. */
  items: z.number().int().nonnegative(),
  /** True when the token budget (or a read cap) cut the source short. */
  truncated: z.boolean(),
});
export type GroundingSource = z.infer<typeof GroundingSourceSchema>;

/** A source that was requested but could not be read; the prompt ran without it. */
export const GroundingGapSchema = z.object({
  source: z.enum(GROUNDING_SOURCES),
  reason: z.string(),
});
export type GroundingGap = z.infer<typeof GroundingGapSchema>;

export const AIResponseMetaSchema = z.object({
  /** True when no model produced the answer (heuristic fallback, or the call failed). */
  degraded: z.boolean(),
  degradedReason: z.string().optional(),
  /** Model id(s) that were called; `null` when none was. Several are joined with ", ". */
  model: z.string().nullable(),
  provider: z.string().nullable(),
  usage: z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }),
  groundedOn: z.array(GroundingSourceSchema),
  /** Present only when a requested grounding source could not be loaded. */
  groundingGaps: z.array(GroundingGapSchema).optional(),
});
export type AIResponseMeta = z.infer<typeof AIResponseMetaSchema>;

export type AIServiceErrorCode = "AI_UNAVAILABLE" | "AI_CALL_FAILED";

/**
 * A typed AI failure. `meta.degraded` is always true: no model answered.
 * Callers (and the dispatcher) can branch on `code` instead of parsing a message.
 */
export class AIServiceError extends Error {
  readonly code: AIServiceErrorCode;
  meta: AIResponseMeta;

  constructor(
    code: AIServiceErrorCode,
    message: string,
    options: { cause?: unknown; meta?: AIResponseMeta } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AIServiceError";
    this.code = code;
    this.meta = options.meta ?? emptyMeta(message);
  }
}

function emptyMeta(reason: string): AIResponseMeta {
  return {
    degraded: true,
    degradedReason: reason,
    model: null,
    provider: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    groundedOn: [],
  };
}

function tokenCount(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (value && typeof value === "object" && "total" in value) return tokenCount(value.total);
  return 0;
}

function describeModel(model: LanguageModel | EmbeddingModel): {
  model: string;
  provider: string | null;
} {
  if (typeof model === "string") return { model, provider: null };
  const provider = typeof model.provider === "string" ? model.provider : null;
  return { model: String(model.modelId), provider };
}

/**
 * Accumulates what one AI operation did: model calls, token usage, grounding and
 * degradation. One recorder per service operation; see {@link withAIMeta}.
 */
export class AICallRecorder {
  private readonly models: string[] = [];
  private readonly providers: string[] = [];
  private inputTokens = 0;
  private outputTokens = 0;
  private readonly reasons: string[] = [];
  private readonly sources: GroundingSource[] = [];
  private readonly gaps: GroundingGap[] = [];
  private lastFailure: unknown;

  /** Record that a model was used without usage figures. */
  recordModel(model: LanguageModel | EmbeddingModel): void {
    this.noteModel(model);
  }

  /** Record one embedding call: the model and the input tokens it billed. */
  recordEmbedding(model: EmbeddingModel, tokens: number): void {
    this.noteModel(model);
    this.inputTokens += tokenCount(tokens);
  }

  /** Record one model call that returned. `usage` is the AI SDK usage object. */
  recordCall(model: LanguageModel, usage: unknown): void {
    this.noteModel(model);
    if (usage && typeof usage === "object") {
      if ("inputTokens" in usage) this.inputTokens += tokenCount(usage.inputTokens);
      if ("outputTokens" in usage) this.outputTokens += tokenCount(usage.outputTokens);
    }
  }

  /** Record one model call that threw. The operation is degraded from here on. */
  recordFailure(model: LanguageModel, error: unknown): void {
    this.noteModel(model);
    this.lastFailure = error;
    this.degrade(`model call failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** Record that no model could be obtained (the operation cannot proceed with one). */
  recordUnavailable(error: AIServiceError): void {
    this.lastFailure = error;
    this.degrade(error.message);
  }

  /** The error of the last failed model call, if any. */
  get failure(): unknown {
    return this.lastFailure;
  }

  degrade(reason: string): void {
    if (!this.reasons.includes(reason)) this.reasons.push(reason);
  }

  ground(...sources: GroundingSource[]): void {
    this.sources.push(...sources);
  }

  gap(...gaps: GroundingGap[]): void {
    this.gaps.push(...gaps);
  }

  /** Fold a nested operation's recorder into this one (sprint suggestion runs prioritizer + risk). */
  absorb(child: AICallRecorder): void {
    for (const m of child.models) if (!this.models.includes(m)) this.models.push(m);
    for (const p of child.providers) if (!this.providers.includes(p)) this.providers.push(p);
    this.inputTokens += child.inputTokens;
    this.outputTokens += child.outputTokens;
    for (const r of child.reasons) this.degrade(r);
    this.sources.push(...child.sources);
    this.gaps.push(...child.gaps);
    if (child.lastFailure !== undefined) this.lastFailure = child.lastFailure;
  }

  meta(): AIResponseMeta {
    return {
      degraded: this.reasons.length > 0,
      ...(this.reasons.length > 0 ? { degradedReason: this.reasons.join("; ") } : {}),
      model: this.models.length > 0 ? this.models.join(", ") : null,
      provider: this.providers.length > 0 ? this.providers.join(", ") : null,
      usage: { inputTokens: this.inputTokens, outputTokens: this.outputTokens },
      groundedOn: dedupeSources(this.sources),
      ...(this.gaps.length > 0 ? { groundingGaps: this.gaps } : {}),
    };
  }

  private noteModel(model: LanguageModel | EmbeddingModel): void {
    const { model: id, provider } = describeModel(model);
    if (!this.models.includes(id)) this.models.push(id);
    if (provider && !this.providers.includes(provider)) this.providers.push(provider);
  }
}

function dedupeSources(sources: GroundingSource[]): GroundingSource[] {
  const seen = new Map<string, GroundingSource>();
  for (const s of sources) seen.set(`${s.source}\u0000${s.ref ?? ""}`, s);
  return [...seen.values()];
}

const recorderStorage = new AsyncLocalStorage<AICallRecorder>();

/**
 * Run an AI operation and return its value with the {@link AIResponseMeta} of
 * everything it did. Inside `fn`, `trackedGenerateText` records model calls,
 * `markDegraded` records a fallback, and the context loaders record grounding.
 *
 * Failure contract: an {@link AIServiceError} thrown inside (or the error of a
 * failed model call that propagates out) leaves with `meta` attached and
 * `meta.degraded === true`. Errors that are not about the model (GitHub
 * failures, validation) pass through unchanged.
 */
export async function withAIMeta<T>(
  fn: (recorder: AICallRecorder) => Promise<T>
): Promise<{ value: T; meta: AIResponseMeta }> {
  const parent = recorderStorage.getStore();
  const recorder = new AICallRecorder();
  try {
    const value = await recorderStorage.run(recorder, () => fn(recorder));
    parent?.absorb(recorder);
    return { value, meta: recorder.meta() };
  } catch (error) {
    parent?.absorb(recorder);
    throw toTypedError(error, recorder);
  }
}

function toTypedError(error: unknown, recorder: AICallRecorder): unknown {
  if (error instanceof AIServiceError) {
    recorder.degrade(error.message);
    error.meta = recorder.meta();
    return error;
  }
  const failure = recorder.failure;
  if (failure !== undefined) {
    // The model failure itself, or the same failure re-thrown by a wrapper that
    // prefixed its message (`safeCall` maps every error to a `DomainError`).
    const sameFailure =
      error === failure ||
      (error instanceof Error &&
        failure instanceof Error &&
        error.message.includes(failure.message));
    if (sameFailure) {
      const message = error instanceof Error ? error.message : String(error);
      const code = failure instanceof AIServiceError ? failure.code : "AI_CALL_FAILED";
      return new AIServiceError(
        code,
        code === "AI_CALL_FAILED" && !message.startsWith("AI call failed")
          ? `AI call failed: ${message}`
          : message,
        { cause: error, meta: recorder.meta() }
      );
    }
  }
  return error;
}

/** Record a heuristic fallback in the ambient operation (no-op outside {@link withAIMeta}). */
export function markDegraded(reason: string): void {
  recorderStorage.getStore()?.degrade(reason);
}

/** The ambient recorder, for grounding loaders. */
export function currentRecorder(): AICallRecorder | undefined {
  return recorderStorage.getStore();
}

/**
 * The AI SDK's own retry is off: `AIResiliencePolicy` (enabled at startup)
 * retries the model call once, with a breaker and timeout. Leaving the SDK
 * default (2) on would multiply every paid attempt.
 */
export const AI_SDK_MAX_RETRIES = 0;

/**
 * Drop-in for `generateText` that records model, provider and usage (and a
 * failure) on the ambient recorder. Errors are rethrown untouched. Callers get
 * {@link AI_SDK_MAX_RETRIES} unless they set `maxRetries`.
 */
export const trackedGenerateText = (async (options: Parameters<typeof generateText>[0]) => {
  const recorder = recorderStorage.getStore();
  try {
    const result = await generateText({
      maxRetries: AI_SDK_MAX_RETRIES,
      ...options,
    });
    recorder?.recordCall(options.model, result.usage);
    return result;
  } catch (error) {
    recorder?.recordFailure(options.model, error);
    throw error;
  }
}) as typeof generateText;

/** The minimal factory surface the services need (AIServiceFactory satisfies it). */
export interface ModelSource {
  getModel(role: "main" | "fallback" | "research" | "prd"): LanguageModel | null;
  getBestAvailableModel(): LanguageModel | null;
}

/**
 * The model for `role`, falling back to the best available one.
 * @throws AIServiceError `AI_UNAVAILABLE` (degraded) when none is configured.
 */
export function requireModel(
  factory: ModelSource,
  role: "main" | "fallback" | "research" | "prd" = "main"
): LanguageModel {
  const model = factory.getModel(role) || factory.getBestAvailableModel();
  if (!model) {
    throw new AIServiceError(
      "AI_UNAVAILABLE",
      "AI service is not available: configure a provider API key or connect an MCP client that supports sampling"
    );
  }
  return model;
}

/** Put real project context in front of a prompt (unchanged when there is none). */
export function withGrounding(prompt: string, grounding: string | undefined): string {
  return grounding ? `PROJECT CONTEXT (real data):\n${grounding}\n\n${prompt}` : prompt;
}
