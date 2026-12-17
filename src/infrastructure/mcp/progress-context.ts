import { type ProgressReporter, runWithProgress } from "../../domain/progress";

/** At most this many notifications per second reach the client. */
export const PROGRESS_MIN_INTERVAL_MS = 250;

export interface ProgressNotification {
  progress: number;
  total?: number;
  message?: string;
}

export interface ProgressReporterOptions {
  minIntervalMs?: number;
  now?: () => number;
}

/**
 * A reporter that forwards to `send` at most once per `minIntervalMs` and only with a `progress`
 * greater than the last one sent (the MCP spec requires strictly increasing values). The first
 * report and the one that reaches `total` always pass, so a client sees the start and the end.
 * `close()` stops it: a call that has answered cannot notify.
 */
export function createProgressReporter(
  send: (notification: ProgressNotification) => void,
  options: ProgressReporterOptions = {}
): ProgressReporter & { close(): void } {
  const minIntervalMs = options.minIntervalMs ?? PROGRESS_MIN_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastProgress = Number.NEGATIVE_INFINITY;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let closed = false;

  const report = (progress: number, total?: number, message?: string): void => {
    if (closed || !Number.isFinite(progress) || progress <= lastProgress) return;
    const at = now();
    const finishing = total !== undefined && progress >= total;
    if (!finishing && at - lastSentAt < minIntervalMs) return;
    lastProgress = progress;
    lastSentAt = at;
    send({
      progress,
      ...(total !== undefined ? { total } : {}),
      ...(message !== undefined ? { message } : {}),
    });
  };
  return Object.assign(report, {
    close() {
      closed = true;
    },
  });
}

/**
 * Runs `fn` with progress reporting wired to `notify`, or unwired (reports are no-ops) when the
 * caller sent no `progressToken`. A failed notification is dropped: progress is advisory.
 */
export async function withProgress<T>(
  progressToken: string | number | undefined,
  notify: (params: {
    progressToken: string | number;
    progress: number;
    total?: number;
    message?: string;
  }) => Promise<void>,
  fn: () => Promise<T>
): Promise<T> {
  if (progressToken === undefined) return fn();
  const reporter = createProgressReporter((n) => {
    notify({ progressToken, ...n }).catch(() => undefined);
  });
  try {
    return await runWithProgress(reporter, fn);
  } finally {
    reporter.close();
  }
}
