import type { CopilotPullRequestEvent } from "../../domain/events/AgentEvents";
import { type DomainEventBus, domainEventBus } from "../../domain/events/DomainEventBus";
import type { CopilotWorkerService } from "../../services/agent/CopilotWorkerService";
import type { ILogger } from "../logger/index";

/**
 * Keeps Copilot-delegated tasks moving without anyone polling `delegate_to_copilot`:
 * when Copilot opens, readies or closes a PR, sync the linked issue so the task
 * reaches the review queue, completes, or returns to the pool. Events for other
 * repositories are ignored; a failed sync is logged and retried by the next
 * webhook or manual sync (the claim stays in place).
 *
 * Returns the unsubscribe function.
 */
export function registerCopilotWebhookSync(
  deps: {
    copilot: Pick<CopilotWorkerService, "sync">;
    /** `owner/repo` this server is configured for. */
    repository: string;
    logger: ILogger;
  },
  bus: DomainEventBus = domainEventBus
): () => void {
  const wanted = deps.repository.toLowerCase();
  return bus.subscribeByNameAsync(
    "CopilotPullRequest",
    async (event) => {
      const { data } = event as CopilotPullRequestEvent;
      if (data.repository.toLowerCase() !== wanted) return;
      for (const issueNumber of data.issueNumbers) {
        try {
          const outcome = await deps.copilot.sync(issueNumber);
          if (!outcome.ok) {
            deps.logger.warn(
              `Copilot webhook sync for #${issueNumber} refused: ${outcome.code} ${outcome.message}`
            );
          } else if (outcome.failures.length > 0) {
            deps.logger.warn(
              `Copilot webhook sync for #${issueNumber} partially failed: ${outcome.failures
                .map((f) => `${f.target}: ${f.reason}`)
                .join("; ")}`
            );
          }
        } catch (error) {
          deps.logger.error(`Copilot webhook sync for #${issueNumber} failed:`, error);
        }
      }
    },
    { catchErrors: true }
  );
}
