import { hasWorsened, meetsMinSeverity } from "../../domain/insights/scoring";
import type { Insight, InsightSeverity } from "../../domain/insights/types";
import { type ILogger, Logger } from "../../infrastructure/logger/index";

export type InsightPushKind = "insight.raised" | "insight.worsened" | "insight.resolved";

/** What the scheduler hands to its sink; the infrastructure layer turns it into a stream event. */
export type InsightPushEvent =
  | {
      kind: "insight.raised" | "insight.worsened";
      insight: Insight;
      /** Baseline score the insight worsened from; absent for `insight.raised`. */
      previousScore?: number;
    }
  | {
      kind: "insight.resolved";
      insightId: string;
      /** The insight as last seen; absent when it was announced before this process started. */
      insight?: Insight;
      /** Score at which it was last announced. */
      previousScore: number;
    };

/**
 * Durable home of the scores the scheduler last announced, so a restart (or a second
 * replica) does not announce the same insights again. `InsightPushBaselineStore` satisfies it.
 */
export interface PushBaselinePort {
  load(): Promise<Record<string, number>>;
  save(scores: Record<string, number>): Promise<void>;
}

/** One run of the insight feed. */
export interface InsightFeed {
  insights: Insight[];
  complete: boolean;
}

export interface InsightSchedulerOptions {
  /**
   * Produces the current insights (the InsightService feed). Must not act on them. `complete`
   * is false when the run is partial (a detector failed, the snapshot was truncated or the
   * registry unreadable): an insight missing from it may merely be unseen, so nothing resolves.
   */
  run: () => Promise<InsightFeed>;
  /** Delivers one push event. A rejection leaves that insight eligible for retry next tick. */
  publish: (event: InsightPushEvent) => Promise<unknown>;
  /** Where the announced scores persist; without it the baseline lives in memory only. */
  baseline?: PushBaselinePort;
  /** Tick period in ms. `<= 0` means off: {@link InsightScheduler.start} does nothing. */
  intervalMs: number;
  /**
   * Severity floor of the push: weaker insights are never announced (and so never announced as
   * resolved); they stay on the pull side (`insights.list`). Default `low` = announce everything.
   */
  minSeverity?: InsightSeverity;
  logger?: ILogger;
}

export interface InsightTickResult {
  raised: string[];
  worsened: string[];
  /** Ids of announced insights that stopped firing. */
  resolved: string[];
  /** Insight ids whose event could not be published; retried on the next tick. */
  failed: string[];
  /** Set when `run` itself failed or a tick was already in flight. */
  skipped?: "run-failed" | "in-flight" | "baseline-unreadable";
}

/**
 * Preventive push, recommend-only: periodically recomputes insights and tells the
 * event stream about the ones that matter *now* — new ones, and ones that got
 * materially worse (`hasWorsened`) — instead of waiting for someone to ask.
 *
 * Per insight id it remembers the score it last announced. Unchanged or slightly
 * changed insights stay silent every tick; an insight that disappears is announced as
 * `insight.resolved` and forgotten, so its recurrence is announced as new; a score that drops lowers the baseline, so
 * a later climb of the resurface delta is announced again.
 */
export class InsightScheduler {
  private readonly logger: ILogger;
  /** insight id -> score at which it was last announced (or the lower score seen since). */
  private readonly baseline = new Map<string, number>();
  /** insight id -> the insight as last seen, so `insight.resolved` can say what resolved. */
  private readonly lastSeen = new Map<string, Insight>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight = false;
  /** The persisted baseline has been read into {@link baseline} (or there is none to read). */
  private loaded: boolean;
  /** Serialized form last written (or read), to save only on change. */
  private persisted = "";

  constructor(private readonly options: InsightSchedulerOptions) {
    this.logger = options.logger ?? Logger.getInstance();
    this.loaded = options.baseline === undefined;
  }

  get enabled(): boolean {
    return this.options.intervalMs > 0;
  }

  /** Starts the interval. Returns false (and schedules nothing) when disabled or already running. */
  start(): boolean {
    if (!this.enabled || this.timer) return false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    this.logger.info(`Insight push scheduler started (every ${this.options.intervalMs}ms)`);
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async loadBaseline(): Promise<boolean> {
    try {
      const stored = await this.options.baseline?.load();
      for (const [id, score] of Object.entries(stored ?? {})) this.baseline.set(id, score);
      this.persisted = JSON.stringify(Object.fromEntries(this.baseline));
      this.loaded = true;
      return true;
    } catch (error) {
      this.logger.warn("Insight push: reading the persisted baseline failed; will retry", error);
      return false;
    }
  }

  private async saveBaseline(): Promise<void> {
    const port = this.options.baseline;
    if (!port) return;
    const scores = Object.fromEntries(this.baseline);
    const serialized = JSON.stringify(scores);
    if (serialized === this.persisted) return;
    try {
      await port.save(scores);
      this.persisted = serialized;
    } catch (error) {
      this.logger.warn(
        "Insight push: saving the baseline failed; a restart may re-announce",
        error
      );
    }
  }

  /** One diff-and-publish pass. Never rejects. */
  async tick(): Promise<InsightTickResult> {
    const result: InsightTickResult = { raised: [], worsened: [], resolved: [], failed: [] };
    if (this.inFlight) {
      result.skipped = "in-flight";
      return result;
    }
    this.inFlight = true;
    try {
      if (!this.loaded && !(await this.loadBaseline())) {
        // Announcing against an unknown baseline would re-announce everything: wait and retry.
        result.skipped = "baseline-unreadable";
        return result;
      }
      let insights: Insight[];
      let complete: boolean;
      try {
        const floor = this.options.minSeverity ?? "low";
        const feed = await this.options.run();
        complete = feed.complete;
        insights = feed.insights.filter((i) => meetsMinSeverity(i.severity, floor));
      } catch (error) {
        this.logger.warn("Insight push: computing insights failed; keeping previous state", error);
        result.skipped = "run-failed";
        return result;
      }

      const seen = new Set<string>();
      for (const insight of insights) {
        seen.add(insight.id);
        this.lastSeen.set(insight.id, insight);
        const previous = this.baseline.get(insight.id);
        let kind: "insight.raised" | "insight.worsened" | undefined;
        if (previous === undefined) kind = "insight.raised";
        else if (hasWorsened(previous, insight.score)) kind = "insight.worsened";
        else if (insight.score < previous) this.baseline.set(insight.id, insight.score);
        if (!kind) continue;

        const event: InsightPushEvent =
          kind === "insight.raised"
            ? { kind, insight }
            : { kind, insight, previousScore: previous };
        try {
          await this.options.publish(event);
        } catch (error) {
          this.logger.warn(`Insight push: publishing ${kind} for ${insight.id} failed`, error);
          result.failed.push(insight.id);
          continue;
        }
        this.baseline.set(insight.id, insight.score);
        (kind === "insight.raised" ? result.raised : result.worsened).push(insight.id);
      }

      for (const [id, previousScore] of complete ? [...this.baseline] : []) {
        if (seen.has(id)) continue;
        const insight = this.lastSeen.get(id);
        try {
          await this.options.publish({
            kind: "insight.resolved",
            insightId: id,
            ...(insight ? { insight } : {}),
            previousScore,
          });
        } catch (error) {
          this.logger.warn(`Insight push: publishing insight.resolved for ${id} failed`, error);
          result.failed.push(id);
          continue;
        }
        this.baseline.delete(id);
        this.lastSeen.delete(id);
        result.resolved.push(id);
      }
      await this.saveBaseline();
      return result;
    } finally {
      this.inFlight = false;
    }
  }
}
