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
- Fallback chain: main → fallback → prd → research → MCP sampling model
  (`SamplingLanguageModel.ts`, `setSamplingProvider`), skipping any provider whose
  circuit breaker is open (`getModel`/`getBestAvailableModel`); if all are open the
  first configured one is returned so the caller sees the breaker error.
- Resilience (retry, circuit breaker, timeout; cockatiel) is middleware and
  throws. Each service's own try/catch owns the domain fallback. One breaker per
  provider (key = provider name; `sampling`, `embedding` have their own). The policy
  does not retry an `APICallError` with `isRetryable: false`, an error with
  `retryable: false`, or `BrokenCircuitError`. Its timeout `AbortSignal` is passed
  into the provider call. The AI SDK's own retry is off (`AI_SDK_MAX_RETRIES = 0`;
  `trackedGenerateText` and the embed helpers set it) so only the policy retries.
- `ai`@7 usage: `inputTokens` / `outputTokens` are **objects**
  (`{total, …}`). Read `.total`; a number read gives `NaN`.
- **Metering:** `getModel`, the sampling model and `getEmbeddingModel` wrap every
  model with a metering middleware (`createUsageMeteringMiddleware(provider)`; the
  embedding one adds `usage.tokens`), which adds provider-reported usage (streams on
  `finish`) to `getTraceContext()?.usage`. No active trace context → nothing is
  counted. Only server spend is metered; agent-side spend arrives through
  `record_usage`. The debit itself is in `ToolDispatcher` (once per tool call).
- CLI providers (`claude-cli`, `codex-cli`; `CliLanguageModel.ts`, `CliBackends.ts`):
  opt-in via `AI_<ROLE>_PROVIDER` only, never in the fallback chain or inferred
  from a model name; no key and no model needed. Prompts go on stdin; a
  `CliProviderError` with `retryable: false` is not retried by the resilience
  policy. `CliProbe.ts` backs `system doctor` (no model call).
  The child sees an allow-listed environment only (`scrubbedEnv` in
  `CliBackends.ts`): PATH, HOME, USER, LANG/`LC_*`, TMPDIR, TERM, XDG dirs, proxy
  and CA vars, plus its own credentials (claude: `CLAUDE_CODE_OAUTH_TOKEN`,
  `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_*`; codex:
  `OPENAI_API_KEY`, `CODEX_*`). `GITHUB_TOKEN`, `GH_TOKEN`, other providers' keys
  and `SECRETS_DIR` are never passed: prompts carry untrusted issue text and codex
  has a shell tool. Codex stays `--sandbox read-only`. A new CLI credential goes in
  that CLI's `childEnv`, not in the base list.
- Prompts: `prompts/PromptRegistry.ts` (ADR-011). One module per domain,
  `{{var}}` templates, registered at a version into `defaultPromptRegistry`;
  services call `defaultPromptRegistry.render(id, vars)`. Re-registering an
  id+version throws.
- Embedding vectors are cached process-wide (`EmbeddingSupport.ts`), keyed by
  embedding model + content hash; use `embedText` / `embedTextsCached`, not `embed`.
- Embeddings: `AI_EMBEDDING_MODEL` (default `text-embedding-3-small`),
  `AI_EMBEDDING_API_KEY` (falls back to `OPENAI_API_KEY`), `AI_EMBEDDING_BASE_URL`.

## Tests

`pnpm run test:ai`. Use `src/__tests__/helpers/aiFakes.ts`.
