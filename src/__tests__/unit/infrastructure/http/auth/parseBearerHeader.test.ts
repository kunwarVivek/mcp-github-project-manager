import { describe, expect, it } from "vitest";
import { parseBearerHeader } from "../../../../../infrastructure/http/auth/InboundAuthenticator";

describe("parseBearerHeader", () => {
  it("accepts Bearer and case-insensitive bearer", () => {
    expect(parseBearerHeader("Bearer abc.def-123==")).toEqual({
      kind: "token",
      token: "abc.def-123==",
    });
    expect(parseBearerHeader("bearer tok")).toEqual({ kind: "token", token: "tok" });
    expect(parseBearerHeader("BEARER   tok")).toEqual({ kind: "token", token: "tok" });
  });

  it("treats missing header or other scheme as absent", () => {
    expect(parseBearerHeader(undefined)).toEqual({ kind: "absent" });
    expect(parseBearerHeader("Basic abc")).toEqual({ kind: "absent" });
    expect(parseBearerHeader("Bearerx abc")).toEqual({ kind: "absent" });
  });

  it("rejects empty and multi-token credentials as malformed", () => {
    expect(parseBearerHeader("Bearer")).toEqual({ kind: "malformed" });
    expect(parseBearerHeader("Bearer   ")).toEqual({ kind: "malformed" });
    expect(parseBearerHeader("Bearer a b")).toEqual({ kind: "malformed" });
    expect(parseBearerHeader("Bearer ===")).toEqual({ kind: "malformed" });
  });

  it("rejects crafted long whitespace headers quickly", () => {
    const headers = [
      `Bearer ${" ".repeat(100000)}x y`,
      `Bearer ${" ".repeat(100000)}!`,
      `Bearer ${"\t".repeat(100000)}x`,
      `Bearer ${"x".repeat(100000)}!`,
      `Bearer ${"=".repeat(100000)}!`,
    ];
    for (const h of headers) {
      const t = performance.now();
      const r = parseBearerHeader(h);
      expect(performance.now() - t).toBeLessThan(50);
      expect(r.kind).toBe("malformed");
    }
  });
});
