import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  AIServiceError,
  markDegraded,
  requireModel,
  trackedGenerateText,
  withAIMeta,
} from "../../../../../services/ai/context/response-meta";
import { mapErrorToMCPError } from "../../../../../services/utils/ErrorMapper";
import { fakeFactory, fakeModel, modelResult } from "./harness";

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
}));

const generate = generateText as unknown as Mock;
const call = () => trackedGenerateText({ model: fakeModel, prompt: "p" });

describe("AIResponseMeta recording", () => {
  beforeEach(() => {
    generate.mockReset();
  });

  it("turns the AI SDK's own retry off (the resilience policy retries), unless the caller sets it", async () => {
    generate.mockResolvedValue(modelResult("a", { input: 1, output: 1 }));

    await call();
    await trackedGenerateText({ model: fakeModel, prompt: "p", maxRetries: 4 });

    expect(generate.mock.calls[0][0]).toMatchObject({ maxRetries: 0 });
    expect(generate.mock.calls[1][0]).toMatchObject({ maxRetries: 4 });
  });

  it("sums provider-reported input/output tokens across calls (ai@7 {total} objects, no NaN)", async () => {
    generate
      .mockResolvedValueOnce(modelResult("a", { input: 120, output: 30 }))
      .mockResolvedValueOnce(modelResult("b", { input: 80, output: 10 }));

    const { meta } = await withAIMeta(async () => {
      await call();
      await call();
      return "done";
    });

    expect(meta.usage).toEqual({ inputTokens: 200, outputTokens: 40 });
    expect(meta.model).toBe("test-model-1");
    expect(meta.provider).toBe("test-provider");
    expect(meta.degraded).toBe(false);
  });

  it("is not degraded and names no model when the operation needed none", async () => {
    const { meta } = await withAIMeta(async () => 1);
    expect(meta).toMatchObject({
      degraded: false,
      model: null,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  });

  it("reports a heuristic fallback as degraded with the reason", async () => {
    const { meta } = await withAIMeta(async () => {
      markDegraded("keyword fallback");
      return 1;
    });
    expect(meta.degraded).toBe(true);
    expect(meta.degradedReason).toBe("keyword fallback");
  });

  it("marks a swallowed model failure as degraded and keeps the usage of the calls that succeeded", async () => {
    generate
      .mockResolvedValueOnce(modelResult("ok", { input: 50, output: 5 }))
      .mockRejectedValueOnce(new Error("429"));

    const { meta } = await withAIMeta(async () => {
      await call();
      await call().catch(() => "fell back to heuristics");
      return 1;
    });

    expect(meta.degraded).toBe(true);
    expect(meta.degradedReason).toContain("429");
    expect(meta.usage.inputTokens).toBe(50);
  });

  it("surfaces an unavailable model as AI_UNAVAILABLE with meta.degraded=true", async () => {
    const error = await withAIMeta(async () => requireModel(fakeFactory(null))).catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(AIServiceError);
    const typed = error as AIServiceError;
    expect(typed.code).toBe("AI_UNAVAILABLE");
    expect(typed.meta.degraded).toBe(true);
    expect(typed.meta.model).toBeNull();
    expect(typed.message).toMatch(/not available/);
  });

  it("turns a propagating model failure into AI_CALL_FAILED carrying the spend so far", async () => {
    generate
      .mockResolvedValueOnce(modelResult("ok", { input: 7, output: 1 }))
      .mockRejectedValueOnce(new Error("boom"));

    const error = (await withAIMeta(async () => {
      await call();
      await call();
    }).catch((e: unknown) => e)) as AIServiceError;

    expect(error.code).toBe("AI_CALL_FAILED");
    expect(error.meta.degraded).toBe(true);
    expect(error.meta.usage.inputTokens).toBe(7);
    expect(error.message).toContain("boom");
  });

  it("recognises the model failure even after safeCall-style wrapping rewrote the message", async () => {
    generate.mockRejectedValueOnce(new Error("upstream 503"));

    const error = (await withAIMeta(async () => {
      try {
        await call();
      } catch (e) {
        throw mapErrorToMCPError(e);
      }
    }).catch((e: unknown) => e)) as AIServiceError;

    expect(error).toBeInstanceOf(AIServiceError);
    expect(error.code).toBe("AI_CALL_FAILED");
    expect(error.meta.degraded).toBe(true);
  });

  it("lets non-AI errors (GitHub, validation) pass through untyped", async () => {
    const original = new Error("GitHub 404");
    const error = await withAIMeta(async () => {
      throw original;
    }).catch((e: unknown) => e);
    expect(error).toBe(original);
  });

  it("folds a nested operation's usage and degradation into the enclosing one", async () => {
    generate.mockResolvedValue(modelResult("x", { input: 10, output: 2 }));

    const { meta } = await withAIMeta(async () => {
      await call();
      await withAIMeta(async () => {
        await call();
        markDegraded("inner heuristic");
      });
    });

    expect(meta.usage).toEqual({ inputTokens: 20, outputTokens: 4 });
    expect(meta.degraded).toBe(true);
    expect(meta.degradedReason).toBe("inner heuristic");
  });

  it("keeps concurrent operations separate", async () => {
    generate.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 1));
      return modelResult("x", { input: 5, output: 1 });
    });

    const [a, b] = await Promise.all([
      withAIMeta(async () => {
        await call();
        await call();
      }),
      withAIMeta(async () => {
        await call();
      }),
    ]);

    expect(a.meta.usage.inputTokens).toBe(10);
    expect(b.meta.usage.inputTokens).toBe(5);
  });
});
