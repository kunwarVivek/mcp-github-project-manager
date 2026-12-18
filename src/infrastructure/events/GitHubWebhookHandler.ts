import * as crypto from "node:crypto";
import { ResourceType } from "../../domain/resource-types";
import { getSecret, WEBHOOK_ALLOW_UNSIGNED } from "../../env";
import { type ILogger, Logger } from "../logger/index";

/** A GitHub resource object embedded in a webhook payload. */
export interface WebhookResource {
  id: string | number;
  [key: string]: unknown;
}

/** The parts of a GitHub webhook payload the handler reads. */
export interface GitHubWebhookPayload {
  action?: string;
  projects_v2?: WebhookResource;
  projects_v2_item?: {
    content_type?: string;
    content_node_id?: string;
    project_node_id?: string;
    [key: string]: unknown;
  };
  /** `projects_v2_item.edited`: which field changed, from what to what. */
  changes?: { field_value?: Record<string, unknown>; [key: string]: unknown };
  milestone?: WebhookResource;
  issue?: WebhookResource;
  pull_request?: WebhookResource;
  review?: WebhookResource;
  check_run?: WebhookResource;
  check_suite?: WebhookResource;
  parent_issue?: WebhookResource;
  sub_issue?: WebhookResource;
  blocked_issue?: WebhookResource;
  blocking_issue?: WebhookResource;
  repository?: { full_name?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface WebhookEvent {
  id: string;
  type: string;
  timestamp: string;
  payload: GitHubWebhookPayload;
  signature: string;
  delivery: string;
}

export interface ResourceEvent {
  id: string;
  type: "created" | "updated" | "deleted" | "closed" | "reopened";
  resourceType: ResourceType;
  resourceId: string;
  timestamp: string;
  data: unknown;
  /** `system` = produced by this server itself (insight push). */
  source: "github" | "api" | "system";
  metadata?: Record<string, unknown>;
  /**
   * Fine-grained name, `<x-github-event>.<action>` for webhooks (e.g. `issues.labeled`,
   * `check_run.completed`) or a domain kind (`insight.raised`, `mutation.completed`).
   * Absent on events stored before the envelope existed.
   */
  kind?: string;
  /** What the event is about, e.g. `owner/repo#12`. */
  subject?: string;
  /** `owner/repo` the event belongs to, when known. */
  repo?: string;
}

/**
 * `success` is false only when conversion threw (`errors` says why). A delivery that
 * maps to no resource event (`ping`, `push`, an unhandled type) is a successful
 * no-op: `success: true, skipped: true, reason`.
 */
export interface WebhookProcessingResult {
  success: boolean;
  events: ResourceEvent[];
  errors: string[];
  skipped: boolean;
  reason?: string;
}

/** The repository issue or pull request behind a Projects v2 content node. */
export interface ContentRef {
  /** `owner/repo` */
  repo: string;
  number: number;
  kind: "issue" | "pull_request";
}

/** Resolves a Projects v2 `content_node_id` to its issue/PR; `undefined` when unknown (a draft issue). */
export type ContentRefResolver = (nodeId: string) => Promise<ContentRef | undefined>;

/** `{ field, from, to }` of a `projects_v2_item.edited` payload's `changes.field_value`. */
function fieldChangeOf(
  changes: GitHubWebhookPayload["changes"]
): { field: string; type?: string; from?: unknown; to?: unknown } | undefined {
  const value = changes?.field_value;
  if (!value || typeof value.field_name !== "string") return undefined;
  const shown = (v: unknown): unknown => {
    if (v && typeof v === "object") {
      const named = v as { name?: unknown; title?: unknown };
      return named.name ?? named.title ?? v;
    }
    return v;
  };
  return {
    field: value.field_name,
    ...(typeof value.field_type === "string" ? { type: value.field_type } : {}),
    ...("from" in value ? { from: shown(value.from) } : {}),
    ...("to" in value ? { to: shown(value.to) } : {}),
  };
}

export class GitHubWebhookHandler {
  private readonly logger: ILogger;
  /** Read on every delivery so a rotated `SECRETS_DIR/WEBHOOK_SECRET` needs no restart. */
  private readonly secret: () => string;
  private readonly allowUnsigned: boolean;
  private contentResolver?: ContentRefResolver;

  constructor(
    webhookSecret?: string | (() => string),
    allowUnsigned: boolean = WEBHOOK_ALLOW_UNSIGNED,
    logger?: ILogger
  ) {
    this.secret =
      typeof webhookSecret === "function"
        ? webhookSecret
        : webhookSecret
          ? () => webhookSecret
          : () => getSecret("WEBHOOK_SECRET") ?? "";
    this.allowUnsigned = allowUnsigned;
    this.logger = logger ?? Logger.getInstance();
  }

  /** Lets Projects v2 item events name the issue/PR (`owner/repo#N`) instead of a node id. */
  setContentRefResolver(resolver: ContentRefResolver | undefined): void {
    this.contentResolver = resolver;
  }

  /**
   * Validate GitHub webhook signature.
   *
   * Security: fails closed. If no webhook secret is configured, requests are
   * rejected unless WEBHOOK_ALLOW_UNSIGNED (or the constructor override) is
   * explicitly enabled for trusted local/dev use. This prevents forged,
   * unsigned webhooks from injecting resource events in production.
   */
  async validateSignature(payload: Buffer | string, signature: string): Promise<boolean> {
    const secret = this.secret();
    if (!secret) {
      if (this.allowUnsigned) {
        this.logger.warn(
          "WEBHOOK_ALLOW_UNSIGNED is enabled and no webhook secret is configured — " +
            "accepting unsigned webhook. Do NOT use this in production."
        );
        return true;
      }
      this.logger.error(
        "Rejecting webhook: no WEBHOOK_SECRET configured. Set WEBHOOK_SECRET to enable " +
          "signature validation, or WEBHOOK_ALLOW_UNSIGNED=true for trusted local/dev use."
      );
      return false; // Fail closed
    }

    if (!signature) {
      this.logger.error("No signature provided in webhook request");
      return false;
    }

    try {
      // GitHub sends signature as "sha256=<hash>"
      const expectedSignature = signature.startsWith("sha256=") ? signature : `sha256=${signature}`;

      // GitHub signs the raw request bytes; hash a Buffer as-is, never a decoded string.
      const hmac = crypto.createHmac("sha256", secret);
      if (typeof payload === "string") hmac.update(payload, "utf8");
      else hmac.update(payload);
      const computedSignature = `sha256=${hmac.digest("hex")}`;

      // Use timingSafeEqual to prevent timing attacks
      const expectedBuffer = Buffer.from(expectedSignature, "utf8");
      const computedBuffer = Buffer.from(computedSignature, "utf8");

      if (expectedBuffer.length !== computedBuffer.length) {
        return false;
      }

      return crypto.timingSafeEqual(expectedBuffer, computedBuffer);
    } catch (error) {
      this.logger.error("Error validating webhook signature:", error);
      return false;
    }
  }

  /**
   * Process incoming webhook event
   */
  async processWebhookEvent(event: WebhookEvent): Promise<WebhookProcessingResult> {
    const result: WebhookProcessingResult = {
      success: false,
      events: [],
      errors: [],
      skipped: false,
    };

    try {
      this.logger.info(`Processing webhook event: ${event.type} (${event.id})`);

      // Convert webhook to resource events
      const resourceEvents = await this.convertToResourceEvents(event);

      if (resourceEvents.length === 0) {
        result.skipped = true;
        result.success = true;
        result.reason =
          event.type === "ping"
            ? "ping acknowledged"
            : `No relevant resource events found for webhook type: ${event.type}`;
        this.logger.debug(result.reason);
        return result;
      }

      result.events = resourceEvents;
      result.success = true;

      this.logger.info(
        `Successfully processed webhook ${event.id}: generated ${resourceEvents.length} resource events`
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error processing webhook";
      result.errors.push(errorMessage);
      this.logger.error(`Failed to process webhook ${event.id}:`, error);
    }

    return result;
  }

  /**
   * Convert GitHub webhook to resource events
   */
  async convertToResourceEvents(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    const events: ResourceEvent[] = [];

    try {
      switch (webhook.type) {
        case "projects_v2":
          events.push(...(await this.handleProjectsV2Event(webhook)));
          break;
        case "projects_v2_item":
          events.push(...(await this.handleProjectsV2ItemEvent(webhook)));
          break;
        case "milestone":
          events.push(...(await this.handleMilestoneEvent(webhook)));
          break;
        case "issues":
          events.push(...(await this.handleIssueEvent(webhook)));
          break;
        case "pull_request":
          events.push(...(await this.handlePullRequestEvent(webhook)));
          break;
        case "pull_request_review":
          events.push(...this.handlePullRequestReviewEvent(webhook));
          break;
        case "check_run":
        case "check_suite":
          events.push(...this.handleCheckEvent(webhook));
          break;
        case "sub_issues":
          events.push(...this.handleSubIssuesEvent(webhook));
          break;
        case "issue_dependencies":
          events.push(...this.handleIssueDependenciesEvent(webhook));
          break;
        case "project_card":
        case "project_column":
        case "project":
          events.push(...(await this.handleLegacyProjectEvent(webhook)));
          break;
        default:
          this.logger.debug(`Unhandled webhook type: ${webhook.type}`);
      }
    } catch (error) {
      this.logger.error(`Error converting webhook ${webhook.type} to resource events:`, error);
      throw error;
    }

    return events;
  }

  /**
   * Envelope fields shared by every webhook-derived event: fine-grained kind,
   * subject and repository, so consumers can route without parsing `data`.
   */
  private envelope(
    webhook: WebhookEvent,
    subject: string | undefined,
    repoOverride?: string
  ): Pick<ResourceEvent, "kind" | "subject" | "repo"> {
    const repo = repoOverride ?? webhook.payload.repository?.full_name;
    const out: Pick<ResourceEvent, "kind" | "subject" | "repo"> = {
      kind: `${webhook.type}.${webhook.payload.action ?? "unknown"}`,
    };
    if (subject) out.subject = subject;
    if (repo) out.repo = repo;
    return out;
  }

  /** `owner/repo#12`, or `#12` when the payload names no repository. */
  private issueSubject(webhook: WebhookEvent, number: unknown): string | undefined {
    if (typeof number !== "number" && typeof number !== "string") return undefined;
    const repo = webhook.payload.repository?.full_name;
    return `${repo ?? ""}#${number}`;
  }

  private numberOf(resource: WebhookResource | undefined): unknown {
    return resource?.number;
  }

  /**
   * Stable resource id of an issue or pull request: `owner/repo#12`, the same ref
   * `subject` and the insight layer use. The numeric GitHub id (unstable across
   * transfers, unknown to agents) rides in metadata. Falls back to the GitHub id
   * when the payload names no repository or number.
   */
  private resourceRef(webhook: WebhookEvent, resource: WebhookResource): string {
    const repo = webhook.payload.repository?.full_name;
    const number = resource.number;
    return repo && (typeof number === "number" || typeof number === "string")
      ? `${repo}#${number}`
      : resource.id.toString();
  }

  private async resolveContent(nodeId: string): Promise<ContentRef | undefined> {
    if (!this.contentResolver) return undefined;
    try {
      return await this.contentResolver(nodeId);
    } catch (error) {
      this.logger.warn(`Could not resolve project item content ${nodeId}:`, error);
      return undefined;
    }
  }

  /**
   * Handle GitHub Projects v2 events
   */
  private async handleProjectsV2Event(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    const { action, projects_v2: project } = webhook.payload;

    if (!project) {
      return [];
    }

    const eventType = this.mapActionToEventType(action);
    if (!eventType) {
      return [];
    }

    return [
      {
        id: `${webhook.id}-project-${project.id}`,
        type: eventType,
        resourceType: ResourceType.PROJECT,
        resourceId: project.id.toString(),
        timestamp: webhook.timestamp,
        data: project,
        source: "github",
        ...this.envelope(webhook, `project/${project.id}`),
        metadata: {
          action,
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * Handle GitHub Projects v2 item events (issues, pull requests and draft issues).
   */
  private async handleProjectsV2ItemEvent(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    const { action, projects_v2_item: item } = webhook.payload;

    if (!item?.content_node_id) {
      return [];
    }

    const eventType = this.mapActionToEventType(action) ?? this.fallbackType(action);
    if (!eventType) {
      return [];
    }

    const ref = await this.resolveContent(item.content_node_id);
    const refText = ref ? `${ref.repo}#${ref.number}` : undefined;
    const isPullRequest = ref ? ref.kind === "pull_request" : item.content_type === "PullRequest";
    const change = fieldChangeOf(webhook.payload.changes);

    return [
      {
        id: `${webhook.id}-issue-${item.content_node_id}`,
        type: eventType,
        resourceType: isPullRequest ? ResourceType.PULL_REQUEST : ResourceType.ISSUE,
        resourceId: refText ?? item.content_node_id,
        timestamp: webhook.timestamp,
        data: item,
        source: "github",
        ...this.envelope(
          webhook,
          refText ?? `project/${item.project_node_id ?? "unknown"}/${item.content_node_id}`,
          ref?.repo
        ),
        metadata: {
          action,
          contentType: item.content_type,
          projectId: item.project_node_id,
          contentNodeId: item.content_node_id,
          ...(change
            ? {
                field: change.field,
                ...(change.type ? { fieldType: change.type } : {}),
                ...("from" in change ? { from: change.from } : {}),
                ...("to" in change ? { to: change.to } : {}),
              }
            : {}),
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * Handle milestone events
   */
  private async handleMilestoneEvent(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    const { action, milestone } = webhook.payload;

    if (!milestone) {
      return [];
    }

    const eventType = this.mapActionToEventType(action) ?? this.fallbackType(action);
    if (!eventType) {
      return [];
    }

    const repo = webhook.payload.repository?.full_name;
    return [
      {
        id: `${webhook.id}-milestone-${milestone.id}`,
        type: eventType,
        resourceType: ResourceType.MILESTONE,
        resourceId: milestone.id.toString(),
        timestamp: webhook.timestamp,
        data: milestone,
        source: "github",
        ...this.envelope(
          webhook,
          `${repo ? `${repo}/` : ""}milestones/${milestone.number ?? milestone.id}`
        ),
        metadata: {
          action,
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * Handle issue events (every action: labeled, assigned, … map to "updated")
   */
  private async handleIssueEvent(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    const { action, issue } = webhook.payload;

    if (!issue) {
      return [];
    }

    const eventType = this.mapActionToEventType(action) ?? this.fallbackType(action);
    if (!eventType) {
      return [];
    }

    return [
      {
        id: `${webhook.id}-issue-${issue.id}`,
        type: eventType,
        resourceType: ResourceType.ISSUE,
        resourceId: this.resourceRef(webhook, issue),
        timestamp: webhook.timestamp,
        data: issue,
        source: "github",
        ...this.envelope(webhook, this.issueSubject(webhook, issue.number)),
        metadata: {
          action,
          githubId: issue.id,
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * Handle pull request events (treated as issues for project management)
   */
  private async handlePullRequestEvent(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    const { action, pull_request } = webhook.payload;

    if (!pull_request) {
      return [];
    }

    const eventType = this.mapActionToEventType(action) ?? this.fallbackType(action);
    if (!eventType) {
      return [];
    }

    return [
      {
        id: `${webhook.id}-pr-${pull_request.id}`,
        type: eventType,
        resourceType: ResourceType.PULL_REQUEST,
        resourceId: this.resourceRef(webhook, pull_request),
        timestamp: webhook.timestamp,
        data: pull_request,
        source: "github",
        ...this.envelope(webhook, this.issueSubject(webhook, pull_request.number)),
        metadata: {
          action,
          isPullRequest: true,
          githubId: pull_request.id,
          ...(typeof pull_request.merged === "boolean" ? { merged: pull_request.merged } : {}),
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * PR review submitted / edited / dismissed. The event is about the PR (its
   * resource id), the review rides in `data`.
   */
  private handlePullRequestReviewEvent(webhook: WebhookEvent): ResourceEvent[] {
    const { action, pull_request, review } = webhook.payload;
    if (!pull_request || !review) return [];
    const eventType = this.mapActionToEventType(action) ?? this.fallbackType(action);
    if (!eventType) return [];
    return [
      {
        id: `${webhook.id}-review-${review.id}`,
        type: eventType,
        resourceType: ResourceType.PULL_REQUEST,
        resourceId: this.resourceRef(webhook, pull_request),
        timestamp: webhook.timestamp,
        data: review,
        source: "github",
        ...this.envelope(webhook, this.issueSubject(webhook, pull_request.number)),
        metadata: {
          action,
          isPullRequest: true,
          githubId: pull_request.id,
          reviewState: review.state,
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * check_run / check_suite. The subject is the first associated PR when there is
   * one (what a reviewer or merge gate cares about), else the commit.
   */
  private handleCheckEvent(webhook: WebhookEvent): ResourceEvent[] {
    const { action } = webhook.payload;
    const check =
      webhook.type === "check_run" ? webhook.payload.check_run : webhook.payload.check_suite;
    if (!check) return [];
    const eventType = this.mapActionToEventType(action) ?? this.fallbackType(action);
    if (!eventType) return [];

    const prs = check.pull_requests;
    const firstPr = Array.isArray(prs) ? (prs[0] as { number?: unknown } | undefined) : undefined;
    const sha = typeof check.head_sha === "string" ? check.head_sha.slice(0, 7) : undefined;
    const repo = webhook.payload.repository?.full_name;
    const subject = firstPr?.number
      ? this.issueSubject(webhook, firstPr.number)
      : sha
        ? `${repo ?? ""}@${sha}`
        : undefined;

    return [
      {
        id: `${webhook.id}-${webhook.type}-${check.id}`,
        type: eventType,
        resourceType: ResourceType.WORKFLOW,
        resourceId: check.id.toString(),
        timestamp: webhook.timestamp,
        data: check,
        source: "github",
        ...this.envelope(webhook, subject),
        metadata: {
          action,
          status: check.status,
          conclusion: check.conclusion,
          webhookId: webhook.id,
          delivery: webhook.delivery,
        },
      },
    ];
  }

  /**
   * sub_issues: sub_issue_added / removed / parent_issue_added / removed. The
   * subject is the parent when the payload names it, else the issue itself.
   */
  private handleSubIssuesEvent(webhook: WebhookEvent): ResourceEvent[] {
    const { action, parent_issue, sub_issue } = webhook.payload;
    const anchor = parent_issue ?? sub_issue;
    if (!anchor || !action) return [];
    return [
      {
        id: `${webhook.id}-sub-issues-${anchor.id}-${sub_issue?.id ?? ""}`,
        type: "updated",
        resourceType: ResourceType.ISSUE,
        resourceId: this.resourceRef(webhook, anchor),
        timestamp: webhook.timestamp,
        data: { parent_issue, sub_issue },
        source: "github",
        ...this.envelope(webhook, this.issueSubject(webhook, this.numberOf(anchor))),
        metadata: { action, webhookId: webhook.id, delivery: webhook.delivery },
      },
    ];
  }

  /**
   * issue_dependencies: blocked_by_added / removed, blocking_added / removed.
   * The subject is the blocked issue (the one whose schedule is at risk).
   */
  private handleIssueDependenciesEvent(webhook: WebhookEvent): ResourceEvent[] {
    const { action, blocked_issue, blocking_issue, issue } = webhook.payload;
    const blocked = blocked_issue ?? issue;
    if (!blocked || !action) return [];
    return [
      {
        id: `${webhook.id}-issue-dependencies-${blocked.id}-${blocking_issue?.id ?? ""}`,
        type: "updated",
        resourceType: ResourceType.RELATIONSHIP,
        resourceId: this.resourceRef(webhook, blocked),
        timestamp: webhook.timestamp,
        data: { blocked_issue: blocked, blocking_issue },
        source: "github",
        ...this.envelope(webhook, this.issueSubject(webhook, this.numberOf(blocked))),
        metadata: { action, webhookId: webhook.id, delivery: webhook.delivery },
      },
    ];
  }

  /**
   * Handle legacy project events (GitHub Projects v1)
   */
  private async handleLegacyProjectEvent(webhook: WebhookEvent): Promise<ResourceEvent[]> {
    // For now, we'll skip legacy project events since we focus on Projects v2
    this.logger.debug(`Skipping legacy project event: ${webhook.type}`);
    return [];
  }

  /**
   * Map GitHub action to our event type
   */
  private mapActionToEventType(action: string | undefined): ResourceEvent["type"] | null {
    switch (action) {
      case "created":
      case "opened":
        return "created";
      case "edited":
      case "updated":
        return "updated";
      case "deleted":
        return "deleted";
      case "closed":
        return "closed";
      case "reopened":
        return "reopened";
      default:
        return null;
    }
  }

  /**
   * GitHub actions without a lifecycle meaning (labeled, assigned, completed,
   * submitted, converted, …) are still changes: report them as "updated" so the
   * stream and the insight layer do not go blind to them. A payload without an
   * action yields nothing.
   */
  private fallbackType(action: string | undefined): ResourceEvent["type"] | null {
    return action ? "updated" : null;
  }

  /**
   * Create a webhook event from HTTP request data
   */
  createWebhookEvent(
    eventType: string,
    payload: GitHubWebhookPayload,
    signature: string,
    delivery: string
  ): WebhookEvent {
    return {
      // One delivery, one id: a redelivery (same X-GitHub-Delivery) produces the same event ids,
      // which the store treats as already stored.
      id: delivery
        ? `webhook-${delivery}`
        : `webhook-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      type: eventType,
      timestamp: new Date().toISOString(),
      payload,
      signature,
      delivery,
    };
  }

  /**
   * Validate webhook payload structure
   */
  validateWebhookPayload(eventType: string, payload: unknown): payload is GitHubWebhookPayload {
    if (!payload || typeof payload !== "object") {
      return false;
    }
    const candidate = payload as GitHubWebhookPayload;

    // Basic validation based on event type
    switch (eventType) {
      case "projects_v2":
        return !!(candidate.projects_v2 && candidate.action);
      case "projects_v2_item":
        return !!(candidate.projects_v2_item && candidate.action);
      case "milestone":
        return !!(candidate.milestone && candidate.action);
      case "issues":
        return !!(candidate.issue && candidate.action);
      case "pull_request":
        return !!(candidate.pull_request && candidate.action);
      case "pull_request_review":
        return !!(candidate.pull_request && candidate.review && candidate.action);
      case "check_run":
        return !!(candidate.check_run && candidate.action);
      case "check_suite":
        return !!(candidate.check_suite && candidate.action);
      case "sub_issues":
        return !!((candidate.parent_issue || candidate.sub_issue) && candidate.action);
      case "issue_dependencies":
        return !!((candidate.blocked_issue || candidate.issue) && candidate.action);
      default:
        return true; // Allow unknown event types for future compatibility
    }
  }
}
