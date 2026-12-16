import { SHUTDOWN_DEADLINE_MS } from "../../env";
import { logger } from "../logger";

/**
 * Manages graceful server shutdown: tracks in-flight requests,
 * waits for completion on SIGTERM/SIGINT, and force-exits after timeout.
 */

/** Minimal logger interface for shutdown messages. */
interface ShutdownLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const DRAIN_POLL_MS = 500;
/** The "waiting for N" line repeats at most this often while N is unchanged. */
const DRAIN_LOG_REPEAT_MS = 5000;

export class GracefulShutdown {
  private inFlightCount = 0;
  private isShuttingDown = false;
  private readonly shutdownTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly logger: ShutdownLogger;

  constructor(
    options: {
      /** How long to wait for in-flight calls to drain; default 60% of the deadline, leaving the rest for closing. */
      shutdownTimeoutMs?: number;
      /** Overall shutdown budget; the process exits with code 1 when it runs out. */
      deadlineMs?: number;
      logger?: ShutdownLogger;
    } = {}
  ) {
    this.deadlineMs = options.deadlineMs ?? SHUTDOWN_DEADLINE_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? Math.floor(this.deadlineMs * 0.6);
    this.logger = options.logger ?? logger;
  }

  /** Whether the server is shutting down. Tools should check this. */
  get shuttingDown(): boolean {
    return this.isShuttingDown;
  }

  /** Track a request starting. */
  trackStart(): void {
    this.inFlightCount++;
  }

  /** Track a request completing. */
  trackEnd(): void {
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
  }

  /** Current in-flight count. */
  get inFlight(): number {
    return this.inFlightCount;
  }

  /**
   * Initiate graceful shutdown:
   * 1. Set shutting-down flag (new requests rejected)
   * 2. Wait for in-flight requests to complete (up to timeout)
   * 3. Run cleanup callback
   * 4. Exit
   */
  async shutdown(cleanupFn?: () => Promise<void>): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    this.logger.info(
      `[Shutdown] Initiating graceful shutdown (${this.inFlightCount} in-flight requests)`
    );

    // Nothing below may keep the process alive past the deadline: a hung drain, an open
    // stream or a stuck cleanup step must end in an exit, not a SIGKILL from the supervisor.
    setTimeout(() => {
      this.logger.error(`[Shutdown] Deadline of ${this.deadlineMs}ms exceeded; exiting`);
      process.exit(1);
    }, this.deadlineMs).unref();

    // Wait for in-flight requests to drain
    const deadline = Date.now() + Math.min(this.shutdownTimeoutMs, this.deadlineMs);
    let loggedCount = -1;
    let loggedAt = 0;
    while (this.inFlightCount > 0 && Date.now() < deadline) {
      const now = Date.now();
      if (this.inFlightCount !== loggedCount || now - loggedAt >= DRAIN_LOG_REPEAT_MS) {
        this.logger.info(`[Shutdown] Waiting for ${this.inFlightCount} in-flight requests...`);
        loggedCount = this.inFlightCount;
        loggedAt = now;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
    }

    if (this.inFlightCount > 0) {
      this.logger.warn(
        `[Shutdown] Force-closing ${this.inFlightCount} in-flight requests after timeout`
      );
    }

    // Run cleanup
    if (cleanupFn) {
      try {
        await cleanupFn();
      } catch (error) {
        this.logger.error(
          `[Shutdown] Cleanup error: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    this.logger.info("[Shutdown] Graceful shutdown complete");
    process.exit(0);
  }

  /** Install SIGINT and SIGTERM handlers. */
  installSignalHandlers(cleanupFn?: () => Promise<void>): void {
    const handler = () => {
      if (this.isShuttingDown) {
        this.logger.warn("[Shutdown] Second signal received; exiting immediately");
        process.exit(1);
      }
      void this.shutdown(cleanupFn);
    };
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  }
}
