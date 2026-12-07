import { isRecord, type Json, SeedToolError } from "../runtime/client";
import type { SeedContext } from "../runtime/context";

/** Shared read helpers for the pm/em/admin journeys. Not a journey: registry.ts does not list it. */

export function rec(value: unknown, label: string): Json {
  if (!isRecord(value)) {
    throw new Error(`${label}: expected an object, got ${JSON.stringify(value)?.slice(0, 200)}`);
  }
  return value;
}

/** An array payload: the value itself, or the first of `keys` holding an array. */
export function arr(value: unknown, label: string, ...keys: string[]): Json[] {
  let list: unknown = value;
  if (!Array.isArray(list) && isRecord(list)) {
    for (const key of keys) {
      if (Array.isArray(list[key] as unknown)) {
        list = list[key];
        break;
      }
    }
  }
  if (!Array.isArray(list)) {
    throw new Error(
      `${label}: expected a list, got ${JSON.stringify(value)?.slice(0, 200)} (looked in ${keys.join(", ") || "the payload"})`
    );
  }
  return list.map((entry, i) => rec(entry, `${label}[${i}]`));
}

export function num(obj: Json, key: string, label: string): number {
  const value = obj[key];
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`${label}: "${key}" should be a number, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function str(obj: Json, key: string, label: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value === "") {
    throw new Error(
      `${label}: "${key}" should be a non-empty string, got ${JSON.stringify(value)}`
    );
  }
  return value;
}

export function isClosedStatus(status: unknown): boolean {
  return status === "closed" || status === "completed";
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Runs a call that MUST fail and returns the typed error; a success is itself the defect. */
export async function expectToolError(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<SeedToolError> {
  try {
    const { data } = await ctx.client.call(tool, args);
    throw new Error(
      `${tool}/${String(args.action)} should have failed but returned ${JSON.stringify(data)?.slice(0, 200)}`
    );
  } catch (error) {
    if (error instanceof SeedToolError) return error;
    throw error;
  }
}

export function dayDiff(iso: string, now: Date): number {
  return Math.floor((new Date(iso).getTime() - now.getTime()) / 86_400_000);
}
