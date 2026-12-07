import { type Json, SeedToolError } from "../runtime/client";
import type { SeedContext } from "../runtime/context";

/**
 * Field readers for the pm/em/admin journeys. Contract helpers (lists, outcomes,
 * refusals) live in support.ts; this file is not a journey: registry.ts does not list it.
 */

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
  return status === "closed" || status === "completed" || status === "CLOSED";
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
