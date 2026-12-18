import {
  type ActionOutcome,
  failedOutcome,
  type NextAction,
  okOutcome,
} from "../../domain/contract/actions";
import type { ListResult } from "../../domain/contract/list-result";
import { listFromRestPage, restPageFromCursor } from "../../domain/contract/paging";
import { buildAttentionDigest } from "../../domain/insights/digest";
import {
  collapseByCause,
  collapseByRootCause,
  collapseSimilar,
  foldSimilar,
} from "../../domain/insights/grouping";
import type { ProjectSnapshot } from "../../domain/insights/snapshot";
import {
  applyAck,
  applySnooze,
  emptyInsightState,
  isAckActive,
  isInsightSuppressed,
  pruneInsightState,
  recordFirstSeen,
  stateKey,
} from "../../domain/insights/state";
import type {
  AttentionDigest,
  Insight,
  InsightAck,
  InsightRole,
  InsightSeverity,
  InsightSnooze,
  InsightStateDocument,
  InsightType,
} from "../../domain/insights/types";
import { getLogger } from "../../infrastructure/logger";
import {
  blockedByEdges,
  DEFAULT_INSIGHT_POLICY,
  type DetectorFailure,
  type InsightPolicy,
  runDetectors,
} from "./detectors";
import { clip } from "./detectors/support";

/** What the service needs from the snapshot reader (`ProjectSnapshotService` satisfies it). */
export interface SnapshotSource {
  take(projectId: string, options?: { fresh?: boolean }): Promise<ProjectSnapshot>;
}

/**
 * What the service needs from the state storage (`InsightStateStore` satisfies it). Insight ids
 * carry no project, so the state is kept per project: one project's acks, snoozes and first-seen
 * times are never visible to, or pruned by, another's.
 */
export interface InsightStatePort {
  read(projectId: string): Promise<InsightStateDocument>;
  /**
   * Applies `mutator` to the fresh document. `maybeLanded` is true when the call is a replay of a
   * write GitHub failed ambiguously, so the document may already hold the mutator's own write; a
   * state that cannot replay leaves it out.
   */
  update(
    projectId: string,
    mutator: (fresh: InsightStateDocument, maybeLanded?: boolean) => InsightStateDocument
  ): Promise<InsightStateDocument>;
}

export interface InsightServiceDeps {
  snapshots: SnapshotSource;
  state: InsightStatePort;
  /** Thresholds, per-role staleness and severity bands; defaults to {@link DEFAULT_INSIGHT_POLICY}. */
  getPolicy?: () => Promise<InsightPolicy>;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export interface InsightListQuery {
  projectId: string;
  role: InsightRole;
  minSeverity?: InsightSeverity;
  /** Run only these detectors. */
  types?: readonly InsightType[];
  /** Page size (default 10). The rest of the ranking is reached with `cursor`. */
  limit?: number;
  /** `pageInfo.nextCursor` of the previous page. */
  cursor?: string;
  /** Bypass the snapshot memo. */
  fresh?: boolean;
  /** With `role: "worker"`: only the insights that concern this agent. */
  agentId?: string;
}

/** The digest plus what a reader needs to judge how complete it is. */
export interface InsightListResult extends AttentionDigest {
  projectId: string;
  snapshot: { takenAt: string; truncated: boolean; truncationNotes: string[] };
  /** Non-fatal problems: a detector that threw, state that could not be read or saved. */
  warnings: string[];
}

export interface AckInput {
  projectId: string;
  insightId: string;
  /** The role acknowledging: the insight is hidden for this role only. */
  role: InsightRole;
  by: string;
  note?: string;
  /** Hours the ack hides the insight; default: the team policy's `insights.ackTtlHours`. */
  ttlHours?: number;
}

export interface SnoozeInput extends Omit<AckInput, "ttlHours"> {
  /** ISO-8601 instant in the future. */
  until: string;
}

/** The insights a push feed compares tick to tick, and whether this run saw everything. */
export interface InsightFeedResult {
  insights: Insight[];
  /**
   * False when the run is partial (a detector failed, the snapshot was truncated or the registry
   * unreadable): an insight missing from it may merely be unseen, not resolved.
   */
  complete: boolean;
}

interface Current {
  snapshot: ProjectSnapshot;
  insights: Insight[];
  failures: DetectorFailure[];
}

/** Whether a run covered every detector over a whole, readable snapshot. */
function isCompleteRun(
  snapshot: ProjectSnapshot,
  failures: readonly DetectorFailure[],
  types: readonly InsightType[] | undefined
): boolean {
  const { truncation } = snapshot.meta;
  return (
    types === undefined &&
    failures.length === 0 &&
    !(truncation.items || truncation.pullRequests || truncation.milestones) &&
    snapshot.platform.registryError === undefined
  );
}

function hasPrunable(state: InsightStateDocument, active: ReadonlySet<string>, now: Date): boolean {
  const stale = (id: string): boolean => !active.has(id);
  return (
    Object.keys(state.firstSeen).some(stale) ||
    Object.values(state.acks).some((a) => stale(a.insightId) || !isAckActive(a, now)) ||
    Object.values(state.snoozes).some(
      (s) => stale(s.insightId) || Date.parse(s.until) <= now.getTime()
    )
  );
}

/**
 * Detects, ranks and tracks attention-worthy conditions of one project.
 *
 * RECOMMEND-ONLY: insights carry ready-to-send `next` tool calls and the service never
 * executes them. The only thing it ever writes is its own ack/snooze/first-seen state.
 */
export class InsightService {
  private readonly snapshots: SnapshotSource;
  private readonly store: InsightStatePort;
  private readonly getPolicy: () => Promise<InsightPolicy>;
  private readonly clock: () => Date;
  private readonly logger = getLogger("InsightService");

  constructor(deps: InsightServiceDeps) {
    this.snapshots = deps.snapshots;
    this.store = deps.state;
    this.getPolicy = deps.getPolicy ?? (async () => DEFAULT_INSIGHT_POLICY);
    this.clock = deps.now ?? (() => new Date());
  }

  /** Run detectors on one snapshot and collapse by root cause (no state, no writes). */
  private async detect(
    projectId: string,
    options: { fresh?: boolean; types?: readonly InsightType[] } = {}
  ): Promise<Current & { now: Date; policy: InsightPolicy }> {
    const [snapshot, policy] = await Promise.all([
      this.snapshots.take(projectId, options.fresh ? { fresh: true } : undefined),
      this.getPolicy(),
    ]);
    const now = this.clock();
    const run = runDetectors(snapshot, policy, now, options.types);

    const before = new Map(run.insights.map((i) => [i.id, i.relatedSubjects.length]));
    const rooted = collapseByRootCause(run.insights, blockedByEdges(snapshot)).map((insight) => {
      const added = insight.relatedSubjects.length - (before.get(insight.id) ?? 0);
      if (added <= 0) return insight;
      const suffix = ` (+${added} related)`;
      return { ...insight, headline: `${clip(insight.headline, 100 - suffix.length)}${suffix}` };
    });
    // One cause shows once: symptoms fold into their cause with the ids listed in `foldedIds`.
    // Look-alikes are folded later, after ack/snooze removed the hidden ones.
    const insights = collapseByCause(rooted);
    return { snapshot, insights, failures: run.failures, now, policy };
  }

  async list(query: InsightListQuery): Promise<InsightListResult> {
    const { snapshot, insights, failures, now } = await this.detect(query.projectId, {
      fresh: query.fresh,
      types: query.types,
    });
    const warnings = failures.map((f) => `detector ${f.type} failed: ${f.error}`);

    let state: InsightStateDocument;
    try {
      state = await this.store.read(query.projectId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("insight state unreadable; showing insights without ack/snooze", {
        error: message,
      });
      warnings.push(`insight state unreadable (acks and snoozes not applied): ${message}`);
      state = emptyInsightState(now);
    }

    const truncated =
      snapshot.meta.truncation.items ||
      snapshot.meta.truncation.pullRequests ||
      snapshot.meta.truncation.milestones;
    const complete = isCompleteRun(snapshot, failures, query.types);
    // A member folded into a cause is still raised: it keeps its first-seen time and its ack.
    const activeIds = new Set(insights.flatMap((i) => [i.id, ...(i.foldedIds ?? [])]));
    const reconcile = (doc: InsightStateDocument): InsightStateDocument => {
      const seen = recordFirstSeen(doc, [...activeIds], now);
      return complete && hasPrunable(seen, activeIds, now)
        ? pruneInsightState(seen, activeIds, now)
        : seen;
    };

    const reconciled = reconcile(state);
    if (reconciled !== state) {
      try {
        await this.store.update(query.projectId, reconcile);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn("could not persist insight first-seen state", { error: message });
        warnings.push(`insight state not saved (first-seen times may reset): ${message}`);
      }
    }

    const digest = buildAttentionDigest({
      role: query.role,
      insights,
      now,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.minSeverity === undefined ? {} : { minSeverity: query.minSeverity }),
      state: reconciled,
      ...(query.agentId === undefined ? {} : { agentId: query.agentId }),
    });
    return {
      ...digest,
      projectId: query.projectId,
      snapshot: {
        takenAt: snapshot.meta.takenAt,
        truncated,
        truncationNotes: snapshot.meta.truncation.notes,
      },
      warnings,
    };
  }

  /**
   * Every insight currently raised for the project, role-agnostic and unranked, minus the
   * ones a role-less ack or snooze still hides (a role's own ack never hides it from the feed). Feeds the preventive push, which must see what any
   * role would. Read-only: it never writes state. An unreadable state shows everything.
   */
  async listAll(projectId: string, options: { fresh?: boolean } = {}): Promise<Insight[]> {
    return (await this.feed(projectId, options)).insights;
  }

  /**
   * {@link listAll} plus whether the run was `complete`: what the push scheduler diffs, so a
   * partial run (failed detector, truncated snapshot, unreadable registry) never reads as
   * "resolved". Read-only.
   */
  async feed(projectId: string, options: { fresh?: boolean } = {}): Promise<InsightFeedResult> {
    const { snapshot, insights, failures, now } = await this.detect(projectId, options);
    const complete = isCompleteRun(snapshot, failures, undefined);
    let state: InsightStateDocument;
    try {
      state = await this.store.read(projectId);
    } catch (error) {
      this.logger.warn("insight state unreadable; push feed ignores ack/snooze", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { insights: collapseSimilar(insights), complete };
    }
    return {
      insights: collapseSimilar(
        insights.filter((insight) => !isInsightSuppressed(insight, state, now))
      ),
      complete,
    };
  }

  /**
   * One page of {@link listAll}, strongest first (score, then id, so the order is stable
   * while the snapshot is). The cursor is a page number: paging to the end returns every
   * insight of one snapshot exactly once; an insight raised or resolved between two page
   * reads can shift the boundary by one, so a caller that needs a closed set reads one
   * large page.
   */
  async listAllPage(
    projectId: string,
    options: { limit: number; cursor?: string; fresh?: boolean }
  ): Promise<ListResult<Insight>> {
    const page = restPageFromCursor(options.cursor);
    const all = (await this.listAll(projectId, { fresh: options.fresh })).sort(
      (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
    const start = (page - 1) * options.limit;
    return listFromRestPage(all.slice(start, start + options.limit), {
      page,
      perPage: options.limit,
      hasNext: start + options.limit < all.length,
      total: all.length,
      view: "detail",
    });
  }

  /**
   * The raised insights an id stands for (one insight, or the current members of a folded
   * group row), or the outcome that says why `input.role` cannot act on it. A group id is
   * resolved against the views a reader could have seen it in: the role's own list and the
   * role-agnostic feed. An id of a member set that has changed matches neither.
   */
  private async locate(
    input: AckInput
  ): Promise<
    | { targets: Insight[]; groupId?: string; now: Date; policy: InsightPolicy }
    | ActionOutcome<never>
  > {
    const { insights, now, policy } = await this.detect(input.projectId);
    let state: InsightStateDocument;
    try {
      state = await this.store.read(input.projectId);
    } catch {
      state = emptyInsightState(now);
    }
    let targets: Insight[] | undefined;
    let groupId: string | undefined;
    const single = insights.find((i) => i.id === input.insightId);
    if (single) targets = [single];
    else {
      const views = [
        insights.filter(
          (i) => i.roles.includes(input.role) && !isInsightSuppressed(i, state, now, input.role)
        ),
        insights.filter((i) => !isInsightSuppressed(i, state, now)),
      ];
      for (const view of views) {
        const hit = foldSimilar(view).find(
          (g) => g.insight.group !== undefined && g.insight.id === input.insightId
        );
        if (hit) {
          targets = hit.members;
          groupId = hit.insight.id;
          break;
        }
      }
    }
    const listCall = (role: InsightRole, reason: string): NextAction => ({
      tool: "insights",
      args: { action: "list", projectId: input.projectId, role },
      effect: "read",
      reason,
    });
    if (!targets) {
      return failedOutcome("INSIGHT_NOT_FOUND", {
        state: { insightId: input.insightId },
        nextActions: [
          listCall(
            input.role,
            "List what is raised now (it may be resolved already, or the group's members changed) and use an id from there"
          ),
        ],
      });
    }
    const forRole = targets.filter((i) => i.roles.includes(input.role));
    if (forRole.length === 0) {
      const roles = targets[0]?.roles ?? [];
      return failedOutcome("INSIGHT_NOT_FOR_ROLE", {
        state: { insightId: input.insightId, role: input.role, roles },
        nextActions: [
          listCall(
            roles[0] ?? input.role,
            `This insight is addressed to ${roles.join(", ")}: list that role's insights`
          ),
        ],
      });
    }
    return { targets: forRole, ...(groupId === undefined ? {} : { groupId }), now, policy };
  }

  /**
   * Hide an insight until it worsens by the resurface delta. Fails with `INSIGHT_NOT_FOUND`
   * when no detector raises it now (it may already be resolved). Throws if the write fails.
   */
  async ack(input: AckInput): Promise<ActionOutcome<{ ack: InsightAck }>> {
    const found = await this.locate(input);
    if ("ok" in found) return found;
    const { targets, groupId, now, policy } = found;
    const ttlHours = input.ttlHours ?? policy.ackTtlHours;
    const written: InsightAck[] = [];
    await this.store.update(input.projectId, (fresh) => {
      written.length = 0;
      let next = recordFirstSeen(
        fresh,
        targets.map((t) => t.id),
        now
      );
      for (const insight of targets) {
        next = applyAck(
          next,
          {
            insightId: insight.id,
            by: input.by,
            role: input.role,
            scoreAtAck: insight.score,
            ttlHours,
            ...(input.note === undefined ? {} : { note: input.note }),
          },
          now
        );
        const entry = next.acks[stateKey(insight.id, input.role)];
        if (entry) written.push(entry);
      }
      return next;
    });
    const [first] = written;
    if (!first) throw new Error("insight ack was not recorded");
    return okOutcome(
      { ack: first },
      { state: this.outcomeState(input.insightId, targets, groupId) }
    );
  }

  private outcomeState(insightId: string, targets: readonly Insight[], groupId?: string) {
    const score = Math.max(...targets.map((t) => t.score));
    return groupId === undefined
      ? { insightId, score }
      : { insightId, score, members: targets.map((t) => t.id) };
  }

  /** Hide an insight until `until` (or until it worsens by the resurface delta). */
  async snooze(input: SnoozeInput): Promise<ActionOutcome<{ snooze: InsightSnooze }>> {
    const found = await this.locate(input);
    if ("ok" in found) return found;
    const { targets, groupId, now } = found;
    const until = Date.parse(input.until);
    if (Number.isNaN(until) || until <= now.getTime()) {
      return failedOutcome("INVALID_SNOOZE_UNTIL", {
        state: { insightId: input.insightId, until: input.until },
      });
    }
    const written: InsightSnooze[] = [];
    await this.store.update(input.projectId, (fresh) => {
      written.length = 0;
      let next = recordFirstSeen(
        fresh,
        targets.map((t) => t.id),
        now
      );
      for (const insight of targets) {
        next = applySnooze(
          next,
          {
            insightId: insight.id,
            by: input.by,
            role: input.role,
            until: new Date(until).toISOString(),
            scoreAtSnooze: insight.score,
            ...(groupId === undefined ? {} : { groupId }),
            ...(input.note === undefined ? {} : { note: input.note }),
          },
          now
        );
        const entry = next.snoozes[stateKey(insight.id, input.role)];
        if (entry) written.push(entry);
      }
      return next;
    });
    const [first] = written;
    if (!first) throw new Error("insight snooze was not recorded");
    return okOutcome(
      { snooze: first },
      { state: this.outcomeState(input.insightId, targets, groupId) }
    );
  }

  /**
   * Remove a snooze; the insight shows again immediately. With a `role`, that role's snooze
   * (and any legacy role-less one); without, every snooze on the insight. Idempotent.
   */
  async unsnooze(input: {
    projectId: string;
    insightId: string;
    role?: InsightRole;
  }): Promise<ActionOutcome<{ removed: boolean }>> {
    const now = this.clock();
    const outcome = { removed: false };
    await this.store.update(input.projectId, (fresh, maybeLanded) => {
      const doomed = Object.entries(fresh.snoozes)
        .filter(
          ([key, s]) =>
            (s.insightId === input.insightId || s.groupId === input.insightId) &&
            (input.role === undefined ||
              key === stateKey(s.insightId, input.role) ||
              s.role === undefined)
        )
        .map(([key]) => key);
      // After a replay the snoozes being gone may be this call's own doing: it still removed them.
      outcome.removed = doomed.length > 0 || (maybeLanded === true && outcome.removed);
      if (doomed.length === 0) return fresh;
      const rest = Object.fromEntries(
        Object.entries(fresh.snoozes).filter(([key]) => !doomed.includes(key))
      );
      return { ...fresh, updatedAt: now.toISOString(), snoozes: rest };
    });
    return okOutcome({ removed: outcome.removed }, { state: { insightId: input.insightId } });
  }
}
