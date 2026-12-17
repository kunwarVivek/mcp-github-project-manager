import { isDeepStrictEqual } from "node:util";
import { cycleTimePercentiles } from "../../domain/briefs";
import {
  type DailyDigest,
  DailyDigestSchema,
  dayFromIndex,
  dayIndex,
  dayOf,
  orderedSeries,
} from "../../domain/history";
import type { ProjectSnapshot, SnapshotItem } from "../../domain/insights/snapshot";
import type { Insight } from "../../domain/insights/types";
import { getLogger, type ILogger } from "../../infrastructure/logger";
import { DEFAULT_THROUGHPUT_WINDOW_DAYS } from "../briefs/BriefService";
import { judgeMilestone } from "../briefs/milestone-health";
import {
  isAwaitingReview,
  isInProgress,
  isOpen,
  isReady,
  openBlockers,
} from "../insights/detectors/support";

const MS_PER_DAY = 86_400_000;
/** Closed items older than this do not feed the cycle-time median. */
const CYCLE_WINDOW_DAYS = 30;

/** One bounded project read (`ProjectSnapshotService` satisfies it). */
export interface HistorySnapshotSource {
  take(projectId: string): Promise<ProjectSnapshot>;
}

/** The insight feed (`InsightService` satisfies it): one call per digest. */
export interface HistoryInsightSource {
  listAll(projectId: string): Promise<Insight[]>;
}

/** The persistence the service needs (`RegistryHistoryStore` satisfies it). */
export interface HistoryStorePort {
  upsertDay(digest: DailyDigest): Promise<void>;
  readRange(projectId: string, fromDay: string, toDay: string): Promise<DailyDigest[]>;
}

export interface HistoryServiceOptions {
  snapshots: HistorySnapshotSource;
  insights: HistoryInsightSource;
  store: HistoryStorePort;
  now?: () => Date;
  /** Days of closed history behind a milestone's forecast rate. Default 14, like the briefs. */
  throughputWindowDays?: number;
  /**
   * A stored line for today is rewritten only when it is at least this old (and the digest
   * changed), so scheduler ticks do not rewrite it each time. Default 15 minutes.
   */
  rewriteIntervalMs?: number;
  logger?: ILogger;
}

export type RecordOutcome =
  | { status: "recorded"; digest: DailyDigest }
  /** Today's line is on the registry branch and is fresh or unchanged; nothing was written. */
  | { status: "exists" }
  | { status: "failed"; error: string };

/**
 * The digest without the fields that move with the clock alone (the sprint's elapsed fraction
 * and each milestone's forecast date, both "now" plus a rate), for "did anything change".
 */
function substance(digest: DailyDigest): unknown {
  const { sprint, generatedAt: _generatedAt, milestones, ...rest } = digest;
  const { elapsedFraction: _elapsed, ...fixedSprint } = sprint ?? {};
  return {
    ...rest,
    sprint: sprint === undefined ? undefined : fixedSprint,
    milestones: milestones.map(({ forecastAt: _forecastAt, ...m }) => m),
  };
}

function isBlocked(item: SnapshotItem): boolean {
  return (
    isOpen(item) &&
    (openBlockers(item).length > 0 ||
      item.agentStatus === "blocked" ||
      /block/i.test(item.status ?? ""))
  );
}

/**
 * The append-only daily history of a project: one digest per project per UTC day on the
 * registry branch. The first tick of a day records the state; later ticks that day replace
 * today's line only when its digest changed and the stored line is older than the rewrite
 * interval. Past days are never touched. History is a by-product: a failed read or write is
 * logged and retried on the next tick, never thrown into a caller's request.
 */
export class HistoryService {
  private readonly now: () => Date;
  private readonly logger: ILogger;
  private readonly windowDays: number;
  private readonly rewriteIntervalMs: number;
  private readonly inFlight = new Map<string, Promise<RecordOutcome>>();
  /** `projectId|day` pairs known to be on the branch, so lazy callers do not re-read it. */
  private readonly confirmed = new Set<string>();

  constructor(private readonly options: HistoryServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? getLogger("HistoryService");
    this.windowDays = options.throughputWindowDays ?? DEFAULT_THROUGHPUT_WINDOW_DAYS;
    this.rewriteIntervalMs = options.rewriteIntervalMs ?? 15 * 60_000;
  }

  /** The digest of the project as of now (one snapshot read, one insight call). Throws when either fails. */
  async buildDigest(projectId: string): Promise<DailyDigest> {
    const snapshot = await this.options.snapshots.take(projectId);
    const insights = await this.options.insights.listAll(projectId);
    const now = this.now();
    const today = dayOf(now);
    const items = snapshot.items;

    const closed = items.filter((i) => i.state === "closed");
    const cycleFloor = now.getTime() - CYCLE_WINDOW_DAYS * MS_PER_DAY;
    const cycle = cycleTimePercentiles(
      closed
        .filter((i) => i.closedAt !== undefined && Date.parse(i.closedAt) >= cycleFloor)
        .map((i) => ({
          createdAt: i.createdAt,
          ...(i.claimedAt !== undefined ? { claimedAt: i.claimedAt } : {}),
          ...(i.closedAt !== undefined ? { closedAt: i.closedAt } : {}),
        }))
    );

    const budgets = new Map<string, { ownerId: string; usedTokens: number; totalTokens: number }>();
    for (const agent of snapshot.agents) {
      const b = agent.budget;
      if (b === undefined) continue;
      const ownerId = b.ownerId ?? agent.id;
      if (!budgets.has(ownerId)) {
        budgets.set(ownerId, {
          ownerId,
          usedTokens: Math.round(b.used),
          totalTokens: Math.round(b.total),
        });
      }
    }

    const sprint = this.currentSprint(snapshot, now);
    return {
      projectId,
      day: today,
      generatedAt: now.toISOString(),
      truncated:
        snapshot.meta.truncation.items ||
        snapshot.meta.truncation.pullRequests ||
        snapshot.meta.truncation.milestones,
      counts: {
        open: items.filter(isOpen).length,
        closed: closed.length,
        inProgress: items.filter(isInProgress).length,
        inReview: items.filter(isAwaitingReview).length,
        blocked: items.filter(isBlocked).length,
        ready: items.filter((i) => isReady(i) && openBlockers(i).length === 0).length,
      },
      closedToday: closed.filter(
        (i) => i.closedAt !== undefined && dayOf(new Date(i.closedAt)) === today
      ).length,
      // The snapshot carries no merge time; a merged PR last touched today is the closest evidence.
      mergedPrsToday: snapshot.pullRequests.filter(
        (p) => p.state === "merged" && dayOf(new Date(p.updatedAt)) === today
      ).length,
      milestones: snapshot.milestones
        .filter((m) => m.state === "open")
        .map((m) => {
          const health = judgeMilestone({ windowDays: this.windowDays }, snapshot, m, now);
          return {
            number: m.number,
            title: m.title,
            ...(m.dueOn !== undefined ? { dueOn: m.dueOn } : {}),
            open: m.openIssues,
            closed: m.closedIssues,
            ...(health.projectedFinish !== undefined ? { forecastAt: health.projectedFinish } : {}),
            verdict: health.verdict === "done" ? ("on_track" as const) : health.verdict,
          };
        }),
      ...(sprint !== undefined ? { sprint } : {}),
      budgets: [...budgets.values()],
      insights: insights.map((i) => ({
        id: i.id,
        type: i.type,
        severity: i.severity,
        score: i.score,
      })),
      ...(cycle.p50Hours !== undefined ? { cycleP50Hours: cycle.p50Hours } : {}),
    };
  }

  private currentSprint(snapshot: ProjectSnapshot, now: Date): DailyDigest["sprint"] {
    const running = snapshot.iterations.find((it) => {
      const start = Date.parse(`${it.startDate.slice(0, 10)}T00:00:00Z`);
      return start <= now.getTime() && now.getTime() < start + it.durationDays * MS_PER_DAY;
    });
    if (running === undefined) return undefined;
    const start = Date.parse(`${running.startDate.slice(0, 10)}T00:00:00Z`);
    const scope = snapshot.items.filter((i) => i.sprint?.iterationId === running.id);
    const completed = scope.filter((i) => i.state === "closed").length;
    return {
      id: running.id,
      title: running.title,
      scope: scope.length,
      completed,
      remaining: scope.length - completed,
      elapsedFraction: Math.min(
        1,
        Math.max(0, (now.getTime() - start) / (running.durationDays * MS_PER_DAY))
      ),
    };
  }

  /**
   * Record today's digest, or refresh today's line when it changed (see the class comment). Never rejects: a failure is
   * logged and reported as `failed`, and the next call tries again. Concurrent calls for one
   * project share one attempt.
   */
  recordToday(projectId: string): Promise<RecordOutcome> {
    const running = this.inFlight.get(projectId);
    if (running) return running;
    const attempt = this.record(projectId).finally(() => this.inFlight.delete(projectId));
    this.inFlight.set(projectId, attempt);
    return attempt;
  }

  private async record(projectId: string): Promise<RecordOutcome> {
    const today = dayOf(this.now());
    try {
      const stored = await this.options.store.readRange(projectId, today, today);
      const line = stored[0];
      if (
        line !== undefined &&
        this.now().getTime() - Date.parse(line.generatedAt) < this.rewriteIntervalMs
      ) {
        this.confirmed.add(`${projectId}|${today}`);
        return { status: "exists" };
      }
      const digest = DailyDigestSchema.parse(await this.buildDigest(projectId));
      if (line !== undefined && isDeepStrictEqual(substance(line), substance(digest))) {
        this.confirmed.add(`${projectId}|${today}`);
        return { status: "exists" };
      }
      await this.options.store.upsertDay(digest);
      this.confirmed.add(`${projectId}|${digest.day}`);
      return { status: "recorded", digest };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`History: recording ${today} for ${projectId} failed; will retry`, {
        error: message,
      });
      return { status: "failed", error: message };
    }
  }

  /** For lazy callers: make sure today is recorded, without re-reading the branch once it is known to be. */
  async ensureToday(projectId: string): Promise<RecordOutcome> {
    if (this.confirmed.has(`${projectId}|${dayOf(this.now())}`)) return { status: "exists" };
    return this.recordToday(projectId);
  }

  /** The last `days` calendar days (today included) that have a digest, ascending. Days without a line are absent. */
  async series(projectId: string, days: number): Promise<DailyDigest[]> {
    const span = Math.max(1, Math.floor(days));
    const today = dayOf(this.now());
    const from = dayFromIndex(dayIndex(today) - span + 1);
    return orderedSeries(await this.options.store.readRange(projectId, from, today));
  }
}
