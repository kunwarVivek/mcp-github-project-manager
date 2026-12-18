import { APICallError } from "@ai-sdk/provider";
import { type MockInstance, vi } from "vitest";
import { AIResiliencePolicy } from "../../../../infrastructure/resilience/AIResiliencePolicy";
import { CliProviderError } from "../../../../services/ai/CliLanguageModel";
import { SamplingUnavailableError } from "../../../../services/ai/SamplingLanguageModel";

const apiError = (statusCode: number, isRetryable: boolean) =>
  new APICallError({
    message: `HTTP ${statusCode}`,
    url: "https://provider.test/v1",
    requestBodyValues: {},
    statusCode,
    isRetryable,
  });

describe("AIResiliencePolicy retry semantics", () => {
  let stderrSpy: MockInstance;

  beforeEach(() => {
    vi.useRealTimers();
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    stderrSpy.mockRestore();
  });

  async function attempts(policy: AIResiliencePolicy, error: unknown, key?: string) {
    let n = 0;
    await policy
      .executeRaw(async () => {
        n++;
        throw error;
      }, key)
      .catch(() => undefined);
    return n;
  }

  it("does not retry a provider 4xx (bad key, bad request, context length)", async () => {
    const policy = new AIResiliencePolicy({ maxRetries: 3, timeoutMs: 5000 });
    expect(await attempts(policy, apiError(401, false))).toBe(1);
    expect(await attempts(policy, apiError(400, false))).toBe(1);
  });

  it("still retries a retryable provider failure (429/5xx)", async () => {
    const policy = new AIResiliencePolicy({ maxRetries: 2, timeoutMs: 5000 });
    expect(await attempts(policy, apiError(429, true))).toBe(3); // 1 try + maxRetries
  });

  it("does not retry when the MCP client cannot sample", async () => {
    const policy = new AIResiliencePolicy({ maxRetries: 3, timeoutMs: 5000 });
    expect(await attempts(policy, new SamplingUnavailableError("client-unsupported"))).toBe(1);
  });

  it("does not retry an open circuit: the call fails fast without invoking the operation", async () => {
    const policy = new AIResiliencePolicy({
      maxRetries: 3,
      consecutiveFailures: 1,
      timeoutMs: 5000,
    });
    await attempts(policy, new Error("down"), "anthropic");
    expect(policy.isCircuitOpen("anthropic")).toBe(true);

    expect(await attempts(policy, new Error("down"), "anthropic")).toBe(0);
  });

  it("keeps one breaker per provider: an outage of one leaves the others usable", async () => {
    const policy = new AIResiliencePolicy({
      maxRetries: 1,
      consecutiveFailures: 1,
      timeoutMs: 5000,
    });
    await attempts(policy, new Error("down"), "anthropic");

    expect(policy.getCircuitState("anthropic")).toBe("open");
    expect(policy.getCircuitState("openai")).toBe("closed");
    expect(policy.getCircuitState()).toBe("open");
    await expect(policy.executeRaw(async () => "ok", "openai")).resolves.toBe("ok");
  });

  it("passes the attempt's timeout signal to the operation and aborts it on timeout", async () => {
    const policy = new AIResiliencePolicy({ maxRetries: 1, timeoutMs: 30 });
    let signal: AbortSignal | undefined;

    await policy
      .executeRaw(
        (s) =>
          new Promise<never>((_, reject) => {
            signal = s;
            s.addEventListener("abort", () => reject(new Error("aborted")));
          })
      )
      .catch(() => undefined);

    expect(signal?.aborted).toBe(true);
  });

  it("request-specific failures do not open the provider breaker", async () => {
    const policy = new AIResiliencePolicy({
      consecutiveFailures: 2,
      maxRetries: 0,
      timeoutMs: 5000,
    });
    await attempts(policy, apiError(400, false), "x");
    await attempts(policy, apiError(400, false), "x");
    await attempts(policy, Object.assign(new Error("unsupported"), { retryable: false }), "x");
    expect(policy.getCircuitState("x")).toBe("closed");

    await attempts(policy, apiError(503, true), "x");
    await attempts(policy, apiError(503, true), "x");
    expect(policy.getCircuitState("x")).toBe("open");
  });

  it("CLI provider outages (not logged in) open the breaker although they are not retryable", async () => {
    const policy = new AIResiliencePolicy({
      consecutiveFailures: 2,
      maxRetries: 0,
      timeoutMs: 5000,
    });
    await attempts(policy, new CliProviderError("not-logged-in", "log in"), "cli");
    await attempts(policy, new CliProviderError("not-logged-in", "log in"), "cli");
    expect(policy.getCircuitState("cli")).toBe("open");
  });
});
