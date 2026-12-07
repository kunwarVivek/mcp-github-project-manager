import { type DomainEventBus, domainEventBus } from "../../domain/events/DomainEventBus";
import type { PoolWebhookSignalEvent } from "../../domain/events/PoolEvents";
import { ResourceType } from "../../domain/resource-types";
import type { ILogger } from "../logger/index";
import { type DomainEventInput, publishDomainEvent } from "./DomainEventPublisher";

/** Stream kinds this sync publishes (`pool.<signal>`), next to the webhook kinds. */
export const POOL_EVENT_KINDS = {
  pr_merged: "pool.pr_merged",
  pr_closed: "pool.pr_closed",
  pr_review: "pool.pr_reviewed",
  check_result: "pool.checks_completed",
} as const;

export interface PoolWebhookSyncDeps {
  /** The live-state memo to drop: a webhook just made it stale. */
  snapshots: { invalidate(projectId?: string): void };
  logger: ILogger;
  /** Defaults to the shared stream publisher (never rejects). */
  publish?: (input: DomainEventInput) => Promise<unknown>;
}

/**
 * Keeps the control plane's picture of the pool current when GitHub-side work moves:
 * on a merged / closed / reviewed PR or a finished check run it drops the project
 * snapshot memo (so the next digest, brief or dashboard read sees the change, not a
 * 30s-old copy) and announces `pool.*` on the event stream. Which tasks that leaves
 * unsettled is the insight layer's finding (`pr_merged_unsettled`); this never moves a
 * claim itself, because settling needs a reviewer's verdict.
 *
 * Generalizes the Copilot-only sync: every repository the webhook route admitted
 * (configured repo + allow-list) is handled. Returns the unsubscribe function.
 */
export function registerPoolWebhookSync(
  deps: PoolWebhookSyncDeps,
  bus: DomainEventBus = domainEventBus
): () => void {
  const publish = deps.publish ?? publishDomainEvent;
  return bus.subscribeByNameAsync(
    "PoolWebhookSignal",
    async (event) => {
      const { data } = event as PoolWebhookSignalEvent;
      deps.snapshots.invalidate();

      const anchor = data.prNumbers[0];
      const subject = anchor === undefined ? data.repository : `${data.repository}#${anchor}`;
      try {
        await publish({
          kind: POOL_EVENT_KINDS[data.signal],
          resourceType: anchor === undefined ? ResourceType.PROJECT : ResourceType.PULL_REQUEST,
          resourceId: subject,
          subject,
          repo: data.repository,
          source: "system",
          data,
          metadata: {
            signal: data.signal,
            prNumbers: data.prNumbers,
            issueNumbers: data.issueNumbers,
            ...(data.reviewState ? { reviewState: data.reviewState } : {}),
            ...(data.conclusion ? { conclusion: data.conclusion } : {}),
          },
        });
      } catch (error) {
        deps.logger.warn(`Pool webhook sync could not announce ${data.signal} ${subject}:`, error);
      }
    },
    { catchErrors: true }
  );
}
