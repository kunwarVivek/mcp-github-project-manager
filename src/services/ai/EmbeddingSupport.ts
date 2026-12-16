import { type EmbeddingModel, embed, embedMany } from "ai";
import { EmbeddingCache } from "../../cache/EmbeddingCache";
import { AI_SDK_MAX_RETRIES, currentRecorder } from "./context/response-meta";

/**
 * Process-level embedding cache shared by every duplicate/related-issue call.
 * Services are built per tool call, so a per-instance cache never hits; this
 * one survives across calls. Entries are keyed by embedding model + the hash of
 * the exact text embedded, so a changed `AI_EMBEDDING_MODEL` (different vector
 * dimension) or an edited issue can never serve a stale vector.
 */
export const sharedEmbeddingCache = new EmbeddingCache();

function cacheKey(model: EmbeddingModel, text: string): { key: string; hash: string } {
  const modelId = typeof model === "string" ? model : `${model.provider}/${model.modelId}`;
  const hash = EmbeddingCache.computeContentHash(text, "");
  return { key: `${modelId}|${hash}`, hash };
}

/** Embed one text (the query side; not cached). Records model and billed tokens. */
export async function embedText(model: EmbeddingModel, text: string): Promise<number[]> {
  const { embedding, usage } = await embed({ model, value: text, maxRetries: AI_SDK_MAX_RETRIES });
  currentRecorder()?.recordEmbedding(model, usage?.tokens ?? 0);
  return embedding;
}

/**
 * Embed many texts, calling the model only for those not in the shared cache.
 * Returns vectors in input order.
 */
export async function embedTextsCached(
  model: EmbeddingModel,
  texts: readonly string[]
): Promise<number[][]> {
  const out: Array<number[] | undefined> = texts.map((text) => {
    const { key, hash } = cacheKey(model, text);
    return sharedEmbeddingCache.get(key, hash) ?? undefined;
  });
  const missing = out.flatMap((v, i) => (v ? [] : [i]));
  if (missing.length > 0) {
    const { embeddings, usage } = await embedMany({
      model,
      values: missing.map((i) => texts[i]),
      maxRetries: AI_SDK_MAX_RETRIES,
    });
    currentRecorder()?.recordEmbedding(model, usage?.tokens ?? 0);
    missing.forEach((textIndex, n) => {
      const { key, hash } = cacheKey(model, texts[textIndex]);
      sharedEmbeddingCache.set(key, hash, embeddings[n]);
      out[textIndex] = embeddings[n];
    });
  }
  return out as number[][];
}
