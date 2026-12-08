# src/services/ai — AI SDK providers, roles, prompts, metering

All model access goes through `AIServiceFactory` (`AIServiceFactory.ts`).

## Add a provider

1. Add it to `AIProvider` and `SUPPORTED_PROVIDERS`.
2. Add `PROVIDER_API_KEYS` (and `PROVIDER_KEY_NAMES` for a global key); optional `PROVIDER_HINTS` prefix.
3. Add a `case` in the provider switch (the default throws "Unsupported AI provider").
4. If auth is not an API key, update `usesApiKey` / `isGloballyConfigured`
   (example: `google-vertex` uses Google ADC via `GOOGLE_VERTEX_PROJECT`).

## Add a model role

Add it to `AIModelRole`, `MODEL_ROLES`, `ROLE_MODEL_ENV` (`AI_<ROLE>_MODEL`),
`PER_ROLE_CONFIG` (`AI_<ROLE>_PROVIDER|_API_KEY|_BASE_URL`), `AIServiceConfig`,
and the key-stripping code.

## Rules

- Read env at call time via `getOptionalConfigValue`; do not cache it.
- `resolveProvider`: explicit `AI_<ROLE>_PROVIDER`, else model-name prefix.
  Unknown provider → `openai-compatible`. Unknown model → `undefined`.
  **Never** fall back silently to another provider or model (a past bug).
  `gemini-*` → `google-vertex` if `GOOGLE_VERTEX_PROJECT` is set, else `google`.
- Fallback chain: main → fallback → any available model → MCP sampling model
  (`SamplingLanguageModel.ts`, `setSamplingProvider`).
- Resilience (retry, circuit breaker, timeout; cockatiel) is middleware and
  throws. Each service's own try/catch owns the domain fallback.
- `ai`@7 usage: `inputTokens` / `outputTokens` are **objects**
  (`{total, …}`). Read `.total`; a number read gives `NaN`.
- **Metering:** `getModel` (and the sampling model) wrap every model with
  `usageMeteringMiddleware`, which adds provider-reported usage (streams on
  `finish`) to `getTraceContext()?.usage`. No active trace context → nothing is
  counted. Only server spend is metered; agent-side spend arrives through
  `record_usage`. The debit itself is in `ToolDispatcher` (once per tool call).
- CLI providers (`claude-cli`, `codex-cli`; `CliLanguageModel.ts`, `CliBackends.ts`):
  opt-in via `AI_<ROLE>_PROVIDER` only, never in the fallback chain or inferred
  from a model name; no key and no model needed. Prompts go on stdin; a
  `CliProviderError` with `retryable: false` is not retried by the resilience
  policy. `CliProbe.ts` backs `system doctor` (no model call).
- Prompts: `prompts/PromptRegistry.ts` (ADR-011). One module per domain,
  `{{var}}` templates, registered at a version into `defaultPromptRegistry`;
  services call `defaultPromptRegistry.render(id, vars)`. Re-registering an
  id+version throws.
- Embeddings: `AI_EMBEDDING_MODEL` (default `text-embedding-3-small`),
  `AI_EMBEDDING_API_KEY` (falls back to `OPENAI_API_KEY`), `AI_EMBEDDING_BASE_URL`.

## Tests

`pnpm run test:ai`. Use `src/__tests__/helpers/aiFakes.ts`.
