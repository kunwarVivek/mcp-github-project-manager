/**
 * Serialize a result to a plain JSON-safe object.
 * Domain entities have methods and non-enumerable properties that
 * JSON.stringify strips. This ensures the MCP response is a plain record.
 */
export function toPlain<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  // Arrays need element-wise serialization
  if (Array.isArray(value)) return value.map(toPlain) as T;
  // Already a plain object — avoid re-wrapping
  if (Object.getPrototypeOf(value) === Object.prototype) return value;
  // Entity / class instance → copy enumerable own properties
  return JSON.parse(JSON.stringify(value));
}
