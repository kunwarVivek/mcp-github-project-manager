/** The hidden HTML comment an idempotent create appends to the body of what it made. */
export const IDEMPOTENCY_MARKER_PATTERN =
  /<!-- mcp-idempotency:v1 key=([0-9a-f]{32}) fp=([0-9a-f]{16}) -->/;

const MARKER_STRIP_PATTERN = new RegExp(`\\s*${IDEMPOTENCY_MARKER_PATTERN.source}`, "g");

/**
 * `body` without that marker. For text read by something other than GitHub
 * (a model, an embedding): the marker is not the author's words.
 */
export function stripIdempotencyMarker(body: string): string {
  return body.replace(MARKER_STRIP_PATTERN, "");
}
