import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient } from "../../../../ui/src/lib/api";
import { createTokenStore } from "../../../../ui/src/lib/auth";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("dashboard API client", () => {
  it("sends the bearer token and returns the parsed body", async () => {
    const fetchMock = vi.fn(async () => json(200, { ok: 1 }));
    const api = createApiClient({
      getToken: () => "abc",
      onUnauthorized: vi.fn(),
      fetch: fetchMock as never,
    });
    expect(await api.get("/api/v1/meta")).toEqual({ ok: 1 });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer abc");
  });

  it("signals 401 so the token prompt opens, and surfaces the server's message on other errors", async () => {
    const onUnauthorized = vi.fn();
    const unauthorized = createApiClient({
      getToken: () => undefined,
      onUnauthorized,
      fetch: (async () => json(401, { error: "invalid_token" })) as never,
    });
    await expect(unauthorized.get("/x")).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();

    const bad = createApiClient({
      getToken: () => "t",
      onUnauthorized,
      fetch: (async () =>
        json(400, { error: "projectId is required: set INSIGHT_PROJECT_ID" })) as never,
    });
    await expect(bad.get("/x")).rejects.toThrow("INSIGHT_PROJECT_ID");
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it("turns a network failure into a readable error", async () => {
    const api = createApiClient({
      getToken: () => "t",
      onUnauthorized: vi.fn(),
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as never,
    });
    await expect(api.get("/x")).rejects.toBeInstanceOf(ApiError);
    await expect(api.get("/x")).rejects.toMatchObject({ status: 0 });
  });
});

describe("token store", () => {
  it("keeps the token in the given storage and survives blocked storage", () => {
    const mem = new Map<string, string>();
    const store = createTokenStore({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => void mem.set(k, v),
      removeItem: (k) => void mem.delete(k),
    });
    expect(store.get()).toBeUndefined();
    store.set("  tok ");
    expect(store.get()).toBe("tok");
    store.clear();
    expect(store.get()).toBeUndefined();

    const blocked = createTokenStore({
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => {
      blocked.set("x");
      blocked.clear();
    }).not.toThrow();
    expect(blocked.get()).toBeUndefined();
  });
});
