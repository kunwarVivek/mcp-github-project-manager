import { setTimeout as delay } from "node:timers/promises";
import type { SeedContext } from "./context";

export function sleep(ms: number): Promise<void> {
  return delay(ms);
}

/**
 * Poll `read` until `done` holds. GitHub is eventually consistent (project
 * item listing lags 2-3 s, search lags longer), so reads that follow a write
 * go through this instead of a fixed sleep. Every poll is a real product call:
 * keep `everyMs` coarse. Throws with the last observed value on timeout.
 */
export async function pollUntil<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  { timeoutMs = 45_000, everyMs = 2_000, initialDelayMs = 0 } = {}
): Promise<T> {
  if (initialDelayMs > 0) await sleep(initialDelayMs);
  const deadline = Date.now() + timeoutMs;
  let last: T = await read();
  while (!done(last)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `${label}: condition not met after ${timeoutMs} ms; last value: ${JSON.stringify(last).slice(0, 500)}`
      );
    }
    await sleep(everyMs);
    last = await read();
  }
  return last;
}

/** Title carrying the run id, so reruns never collide and cleanup can find it. */
export function tagged(ctx: SeedContext, title: string): string {
  return `${title} [${ctx.runId}]`;
}

/** Idempotency key for a create step: stable within a run, unique across runs. */
export function stepKey(ctx: SeedContext, step: string): string {
  return `seed-${ctx.runId}-${step}`;
}
