import { type ILogger, Logger } from "../../infrastructure/logger/index";
import type { RecordOutcome } from "./HistoryService";

export interface HistorySchedulerOptions {
  /** Records today's digest (`HistoryService.recordToday`); must not reject. */
  record: (projectId: string) => Promise<RecordOutcome>;
  projectId: string;
  /** Tick period in ms. `<= 0` means off: {@link HistoryScheduler.start} does nothing. */
  intervalMs: number;
  logger?: ILogger;
}

/**
 * Keeps the daily history filled: ticks on an interval and asks the history service to record
 * today. The service writes only on the first tick of a UTC day, so a short interval costs one
 * cheap read per tick and nothing else. A failed tick is retried by the next one.
 */
export class HistoryScheduler {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight = false;

  constructor(private readonly options: HistorySchedulerOptions) {
    this.logger = options.logger ?? Logger.getInstance();
  }

  get enabled(): boolean {
    return this.options.intervalMs > 0;
  }

  /** Starts the interval (and one immediate tick). Returns false when disabled or already running. */
  start(): boolean {
    if (!this.enabled || this.timer) return false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    this.logger.info(`History digest scheduler started (every ${this.options.intervalMs}ms)`);
    void this.tick();
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One recording pass; `undefined` when one is already running. Never rejects. */
  async tick(): Promise<RecordOutcome | undefined> {
    if (this.inFlight) return undefined;
    this.inFlight = true;
    try {
      return await this.options.record(this.options.projectId);
    } catch (error) {
      this.logger.warn("History digest tick failed", error);
      return { status: "failed", error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.inFlight = false;
    }
  }
}
