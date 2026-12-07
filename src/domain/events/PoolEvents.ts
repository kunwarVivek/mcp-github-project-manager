import { ResourceType } from "../resource-types";
import { DomainEvent } from "./DomainEvent";

/** What GitHub reported that can move a pool task: a PR finished, was reviewed, or its checks ended. */
export type PoolWebhookSignalKind = "pr_merged" | "pr_closed" | "pr_review" | "check_result";

export interface PoolWebhookSignalEventData {
  signal: PoolWebhookSignalKind;
  /** `owner/repo` the signal belongs to. */
  repository: string;
  /** Pull requests the signal is about (a check result names the PRs it gates). */
  prNumbers: number[];
  /** Issues the pull request body links with a closing keyword (`Fixes #42`); empty for check results. */
  issueNumbers: number[];
  /** `approved` | `changes_requested` | `commented` | `dismissed` (pr_review). */
  reviewState?: string;
  /** `success` | `failure` | … (check_result). */
  conclusion?: string;
  /** The webhook delivery that carried it. */
  delivery?: string;
}

/**
 * Event emitted from a signed webhook when GitHub-side work on a pull request changed
 * (merged, closed, reviewed, checks completed). Subscribers refresh live state and
 * announce it; the insight layer finds the tasks left unsettled.
 */
export class PoolWebhookSignalEvent extends DomainEvent<PoolWebhookSignalEventData> {
  public readonly eventType = "PoolWebhookSignal";
  public readonly resourceType = ResourceType.PULL_REQUEST;

  constructor(
    aggregateId: string,
    data: PoolWebhookSignalEventData,
    causedBy: string = "github-webhook"
  ) {
    super(aggregateId, data, causedBy);
  }

  static create(data: PoolWebhookSignalEventData): PoolWebhookSignalEvent {
    const anchor = data.prNumbers[0] ?? data.issueNumbers[0];
    return new PoolWebhookSignalEvent(
      anchor === undefined ? data.repository : `${data.repository}#${anchor}`,
      data
    );
  }
}
