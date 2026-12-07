import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { toCloudEvent } from "../../../../infrastructure/events/EventEnvelope";
import {
  GitHubWebhookHandler,
  type GitHubWebhookPayload,
} from "../../../../infrastructure/events/GitHubWebhookHandler";

const SECRET = "whsec_test";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

/** The path WebhookServer takes: verify signature, build the event, convert it. */
async function receive(type: string, payload: GitHubWebhookPayload, secret = SECRET) {
  const handler = new GitHubWebhookHandler(SECRET, false, logger);
  const body = JSON.stringify(payload);
  const signature = `sha256=${crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
  const valid = await handler.validateSignature(body, signature);
  if (!valid) return { valid, cloudEvents: [] };
  const event = handler.createWebhookEvent(type, payload, signature, "delivery-1");
  const result = await handler.processWebhookEvent(event);
  return { valid, result, cloudEvents: result.events.map(toCloudEvent) };
}

describe("signed webhook -> CloudEvents 1.0", () => {
  const repository = { full_name: "acme/api" };

  it("rejects a forged signature, producing no event", async () => {
    const out = await receive(
      "issues",
      { action: "opened", issue: { id: 1, number: 1 }, repository },
      "attacker-secret"
    );
    expect(out.valid).toBe(false);
    expect(out.cloudEvents).toEqual([]);
  });

  it("maps an opened issue to a spec-conformant event with type and subject", async () => {
    const { cloudEvents } = await receive("issues", {
      action: "opened",
      issue: { id: 101, number: 12, title: "Flaky deploy" },
      repository,
    });
    expect(cloudEvents).toHaveLength(1);
    expect(cloudEvents[0]).toMatchObject({
      specversion: "1.0",
      type: "io.github.mcp-project-manager.issues.opened",
      source: "https://github.com/acme/api",
      subject: "acme/api#12",
      datacontenttype: "application/json",
      data: { resourceId: "acme/api#12", action: "created" },
    });
    expect(cloudEvents[0].id).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(cloudEvents[0].time))).toBe(false);
  });

  it("no longer drops issue actions without a lifecycle meaning (labeled)", async () => {
    const { cloudEvents } = await receive("issues", {
      action: "labeled",
      issue: { id: 101, number: 12 },
      repository,
    });
    expect(cloudEvents.map((e) => e.type)).toEqual([
      "io.github.mcp-project-manager.issues.labeled",
    ]);
    expect(cloudEvents[0].data.action).toBe("updated");
  });

  it("reports a failed check run against the PR it gates", async () => {
    const { cloudEvents } = await receive("check_run", {
      action: "completed",
      check_run: {
        id: 77,
        status: "completed",
        conclusion: "failure",
        head_sha: "abcdef1234567",
        pull_requests: [{ number: 42 }],
      },
      repository,
    });
    expect(cloudEvents[0]).toMatchObject({
      type: "io.github.mcp-project-manager.check_run.completed",
      subject: "acme/api#42",
      data: { metadata: { conclusion: "failure" } },
    });
  });

  it("falls back to the commit when a check suite has no PR", async () => {
    const { cloudEvents } = await receive("check_suite", {
      action: "completed",
      check_suite: { id: 5, head_sha: "abcdef1234567", pull_requests: [] },
      repository,
    });
    expect(cloudEvents[0].subject).toBe("acme/api@abcdef1");
  });

  it("covers PR reviews, sub-issues and issue dependencies", async () => {
    const review = await receive("pull_request_review", {
      action: "submitted",
      pull_request: { id: 900, number: 42 },
      review: { id: 3, state: "changes_requested" },
      repository,
    });
    expect(review.cloudEvents[0]).toMatchObject({
      type: "io.github.mcp-project-manager.pull_request_review.submitted",
      subject: "acme/api#42",
      data: { metadata: { reviewState: "changes_requested" } },
    });

    const sub = await receive("sub_issues", {
      action: "sub_issue_added",
      parent_issue: { id: 1, number: 10 },
      sub_issue: { id: 2, number: 11 },
      repository,
    });
    expect(sub.cloudEvents[0]).toMatchObject({
      type: "io.github.mcp-project-manager.sub_issues.sub_issue_added",
      subject: "acme/api#10",
    });

    const dep = await receive("issue_dependencies", {
      action: "blocked_by_added",
      blocked_issue: { id: 2, number: 11 },
      blocking_issue: { id: 3, number: 13 },
      repository,
    });
    expect(dep.cloudEvents[0]).toMatchObject({
      type: "io.github.mcp-project-manager.issue_dependencies.blocked_by_added",
      subject: "acme/api#11",
    });
  });

  it("emits project item changes for pull requests and draft issues, not only issues", async () => {
    const { cloudEvents } = await receive("projects_v2_item", {
      action: "edited",
      projects_v2_item: {
        content_type: "PullRequest",
        content_node_id: "PR_node",
        project_node_id: "PVT_node",
      },
    });
    expect(cloudEvents).toHaveLength(1);
    expect(cloudEvents[0].type).toBe("io.github.mcp-project-manager.projects_v2_item.edited");
  });
});
