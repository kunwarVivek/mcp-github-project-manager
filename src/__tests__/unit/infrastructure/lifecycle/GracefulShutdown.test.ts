import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { GracefulShutdown } from "../../../../infrastructure/lifecycle/GracefulShutdown";

describe("GracefulShutdown", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let exit: MockInstance<typeof process.exit>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    exit.mockRestore();
  });

  it("exits with code 1 when cleanup hangs past the overall deadline", async () => {
    const shutdown = new GracefulShutdown({ deadlineMs: 1000, logger });

    void shutdown.shutdown(() => new Promise<void>(() => {}));
    await vi.advanceTimersByTimeAsync(999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);

    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs the in-flight wait when the count changes, not on every poll", async () => {
    const shutdown = new GracefulShutdown({
      deadlineMs: 20_000,
      shutdownTimeoutMs: 10_000,
      logger,
    });
    shutdown.trackStart();
    shutdown.trackStart();

    void shutdown.shutdown();
    await vi.advanceTimersByTimeAsync(3000); // six polls, count unchanged
    shutdown.trackEnd();
    await vi.advanceTimersByTimeAsync(600);
    shutdown.trackEnd();
    await vi.advanceTimersByTimeAsync(600);

    const waiting = logger.info.mock.calls.filter(([line]) => String(line).includes("Waiting for"));
    expect(waiting.map(([line]) => String(line))).toEqual([
      "[Shutdown] Waiting for 2 in-flight requests...",
      "[Shutdown] Waiting for 1 in-flight requests...",
    ]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits immediately on a second signal while shutting down", async () => {
    const shutdown = new GracefulShutdown({ deadlineMs: 20_000, logger });
    shutdown.installSignalHandlers(() => new Promise<void>(() => {}));
    const onTerm = process.listeners("SIGTERM").at(-1) as () => void;
    const onInt = process.listeners("SIGINT").at(-1) as () => void;

    try {
      onTerm();
      expect(exit).not.toHaveBeenCalled();
      onInt();
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      process.removeListener("SIGTERM", onTerm);
      process.removeListener("SIGINT", onInt);
    }
  });
});
