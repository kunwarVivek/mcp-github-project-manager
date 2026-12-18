import type { ILogger } from "../../infrastructure/logger";
import { AIResponseCache } from "../ai/AIResponseCache";
import { markDegraded } from "../ai/context/response-meta";
import {
  tokenBudgetManager as sharedTokenBudgetManager,
  TokenBudgetExceededError,
  type TokenBudgetManager,
} from "../ai/TokenBudgetManager";
import { TokenCounter } from "../ai/TokenCounter";

/** Hit/miss counters for the AI generation calls of one context build. */
export interface AICacheStats {
  calls: number;
  hits: number;
}

/** What identifies one generation: every prompt-affecting input. */
export interface BudgetedRequest {
  kind: string;
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
}

/** Process-wide cache shared by default across service instances. */
const sharedAIResponseCache = new AIResponseCache();

/** Stable identity string for a language model (string id or provider/modelId object). */
function describeModel(model: unknown): string {
  if (typeof model === "string") return model;
  if (model && typeof model === "object") {
    const provider = "provider" in model ? model.provider : undefined;
    const modelId = "modelId" in model ? model.modelId : undefined;
    return `${String(provider ?? "")}:${String(modelId ?? "")}`;
  }
  return "unknown";
}

/**
 * Runs an AI object generation through the response cache and the session token
 * budget. Every context generator (business/technical/guidance, contextual
 * references, code examples, dependency context) goes through one of these, so
 * the budget hard stop and the cache cover all of them.
 *
 * The cache key covers every prompt-affecting input (kind, system prompt, prompt,
 * sampling settings) plus the model identity. Cache hits consume no budget. Only
 * successful results are stored; a throwing `produce` propagates, releases its
 * reservation and leaves the cache untouched.
 */
export class BudgetedAI {
  constructor(
    private readonly logger: Pick<ILogger, "warn">,
    private readonly responseCache: AIResponseCache = sharedAIResponseCache,
    private readonly tokenBudget: TokenBudgetManager = sharedTokenBudgetManager
  ) {}

  /** Returns null (after a warning) when the session budget cannot cover the call. */
  async run<T>(
    request: BudgetedRequest,
    model: unknown,
    stats: AICacheStats | undefined,
    produce: () => Promise<{ value: T; usage?: unknown }>
  ): Promise<T | null> {
    const modelId = describeModel(model);
    const content = JSON.stringify(request);
    const cached = this.responseCache.get(content, modelId);
    if (stats) stats.calls += 1;
    if (cached.hit) {
      if (stats) stats.hits += 1;
      return cached.response as T;
    }

    const estimated =
      TokenCounter.estimate(request.system) +
      TokenCounter.estimate(request.prompt) +
      (request.maxOutputTokens ?? 0);
    let sessionId: string | undefined;
    try {
      sessionId = this.tokenBudget.reserve(undefined, estimated);
    } catch (error) {
      if (error instanceof TokenBudgetExceededError) {
        this.logger.warn(
          `AI token budget exhausted; skipping ${request.kind} generation: ${error.message}`
        );
        markDegraded(`AI token budget exhausted: ${request.kind} skipped`);
        return null;
      }
      throw error;
    }

    let produced: { value: T; usage?: unknown };
    try {
      produced = await produce();
    } catch (error) {
      this.tokenBudget.release(sessionId, estimated);
      // A failed call produced nothing, so it is not an AI call for hit accounting.
      if (stats) stats.calls -= 1;
      throw error;
    }
    this.tokenBudget.commit(sessionId, produced.usage, estimated);
    // Responses are plain JSON; round-trip so later mutation of the returned
    // object cannot corrupt the cached copy.
    this.responseCache.set(content, JSON.parse(JSON.stringify(produced.value)), modelId);
    return produced.value;
  }
}
