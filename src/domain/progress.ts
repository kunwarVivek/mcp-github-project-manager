import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Reports how far a long call has got. `progress` must rise on every call; `total`, when known,
 * is the value `progress` ends at.
 */
export type ProgressReporter = (progress: number, total?: number, message?: string) => void;

/** The reporter of the call in flight, scoped per call so concurrent calls never share one. */
const current = new AsyncLocalStorage<ProgressReporter>();

/** Runs `fn` with `reporter` receiving every `reportProgress` made inside it. */
export function runWithProgress<T>(reporter: ProgressReporter, fn: () => T): T {
  return current.run(reporter, fn);
}

/**
 * Reports progress of the call in flight. A no-op when the caller asked for none, so services
 * call it unconditionally.
 */
export function reportProgress(progress: number, total?: number, message?: string): void {
  current.getStore()?.(progress, total, message);
}
