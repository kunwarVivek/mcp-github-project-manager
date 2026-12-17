import { describe, expect, it } from "vitest";
import { stripIdempotencyMarker } from "../../../domain/idempotency-marker";

const MARKER =
  "<!-- mcp-idempotency:v1 key=8819c2bc1881d4db3f258c429980ec21 fp=87305c3c9820206c -->";

describe("stripIdempotencyMarker", () => {
  it("removes the marker an idempotent create appended, with the blank line before it", () => {
    expect(stripIdempotencyMarker(`Calling POST /refunds twice.\n\n${MARKER}`)).toBe(
      "Calling POST /refunds twice."
    );
  });

  it("leaves a body without a marker, and other HTML comments, as they are", () => {
    expect(stripIdempotencyMarker("a <!-- note --> b")).toBe("a <!-- note --> b");
  });
});
