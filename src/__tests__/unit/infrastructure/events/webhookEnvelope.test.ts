import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ResourceType } from "../../../../domain/resource-types";
import { createContentRefResolver } from "../../../../infrastructure/events/ContentRefResolver";
import { toCloudEvent } from "../../../../infrastructure/events/EventEnvelope";
import { EventStore } from "../../../../infrastructure/events/EventStore";
import {
  GitHubWebhookHandler,
  type GitHubWebhookPayload,
} from "../../../../infrastructure/events/GitHubWebhookHandler";

const SECRET = "whsec_test";
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const repository = { full_name: "acme/api" };

async function convert(
  handler: GitHubWebhookHandler,
  type: string,
  payload: GitHubWebhookPayload,
  delivery = "delivery-1"
) {
  const body = JSON.stringify(payload);
  const signature = `sha256=${crypto.createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;
  expect(await handler.validateSignature(body, signature)).toBe(true);
  const result = await handler.processWebhookEvent(
    handler.createWebhookEvent(type, payload, signature, delivery)
  );
  return result;
}

describe("webhook events a subscriber can act on", () => {
  let handler: GitHubWebhookHandler;
  beforeEach(() => {
    handler = new GitHubWebhookHandler(SECRET, false, logger);
  });

  it("names the issue behind issues.labeled as owner/repo#N, with kind and the GitHub id kept", async () => {
    const { events } = await convert(handler, "issues", {
      action: "labeled",
      issue: { id: 101, number: 12 },
      repository,
    });

    expect(events[0]).toMatchObject({
      kind: "issues.labeled",
      subject: "acme/api#12",
      resourceId: "acme/api#12",
      resourceType: ResourceType.ISSUE,
      metadata: { githubId: 101 },
    });
    expect(toCloudEvent(events[0]).subject).toBe("acme/api#12");
  });

  it("types pull request events and reviews as pull_request, filterable in the store", async () => {
    const opened = await convert(handler, "pull_request", {
      action: "opened",
      pull_request: { id: 900, number: 42 },
      repository,
    });
    const reviewed = await convert(handler, "pull_request_review", {
      action: "submitted",
      pull_request: { id: 900, number: 42 },
      review: { id: 3, state: "approved" },
      repository,
    });
    const issue = await convert(handler, "issues", {
      action: "opened",
      issue: { id: 1, number: 5 },
      repository,
    });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webhook-env-"));
    try {
      const store = new EventStore({ storageDirectory: dir }, logger);
      await store.storeEvents([...opened.events, ...reviewed.events, ...issue.events]);
      const prs = await store.getEventsPage({ resourceType: ResourceType.PULL_REQUEST });

      expect(prs.events.map((e) => [e.kind, e.resourceId]).sort()).toEqual([
        ["pull_request.opened", "acme/api#42"],
        ["pull_request_review.submitted", "acme/api#42"],
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("marks whether a closed pull request was merged", async () => {
    const { events } = await convert(handler, "pull_request", {
      action: "closed",
      pull_request: { id: 900, number: 42, merged: true },
      repository,
    });
    expect(events[0].metadata).toMatchObject({ merged: true });
  });

  describe("projects_v2_item.edited", () => {
    const edited: GitHubWebhookPayload = {
      action: "edited",
      projects_v2_item: {
        content_type: "Issue",
        content_node_id: "I_kwDO1",
        project_node_id: "PVT_1",
      },
      changes: {
        field_value: {
          field_name: "agent_status",
          field_type: "single_select",
          from: { id: "a", name: "in_progress" },
          to: { id: "b", name: "review" },
        },
      },
    };

    it("says which field moved from what to what, and which issue it is", async () => {
      handler.setContentRefResolver(async (id) =>
        id === "I_kwDO1" ? { repo: "acme/api", number: 12, kind: "issue" } : undefined
      );
      const { events } = await convert(handler, "projects_v2_item", edited);

      expect(events[0]).toMatchObject({
        kind: "projects_v2_item.edited",
        subject: "acme/api#12",
        resourceId: "acme/api#12",
        repo: "acme/api",
        metadata: { field: "agent_status", from: "in_progress", to: "review" },
      });
    });

    it("types a pull request item as pull_request", async () => {
      handler.setContentRefResolver(async () => ({
        repo: "acme/api",
        number: 7,
        kind: "pull_request",
      }));
      const { events } = await convert(handler, "projects_v2_item", {
        ...edited,
        projects_v2_item: { ...edited.projects_v2_item, content_type: "PullRequest" },
      });
      expect(events[0].resourceType).toBe(ResourceType.PULL_REQUEST);
    });

    it("keeps the field detail and a node-id subject when the issue cannot be resolved", async () => {
      handler.setContentRefResolver(async () => {
        throw new Error("graphql down");
      });
      const { events } = await convert(handler, "projects_v2_item", edited);

      expect(events[0].subject).toBe("project/PVT_1/I_kwDO1");
      expect(events[0].metadata).toMatchObject({ field: "agent_status", to: "review" });
    });

    it("resolves a content node once for the many webhooks one board edit fires", async () => {
      let reads = 0;
      const resolve = createContentRefResolver(async <T>() => {
        reads++;
        return {
          node: { __typename: "Issue", number: 12, repository: { nameWithOwner: "acme/api" } },
        } as T;
      });
      handler.setContentRefResolver(resolve);
      await convert(handler, "projects_v2_item", edited, "d1");
      await convert(handler, "projects_v2_item", edited, "d2");

      expect(reads).toBe(1);
    });
  });

  it("gives a redelivery the same event ids, so the store keeps one event", async () => {
    const payload = { action: "labeled", issue: { id: 1, number: 1 }, repository };
    const first = await convert(handler, "issues", payload, "same-delivery");
    const again = await convert(handler, "issues", payload, "same-delivery");

    expect(again.events[0].id).toBe(first.events[0].id);
  });

  it("reports a ping as a successful no-op, not a failure", async () => {
    const result = await convert(handler, "ping", { zen: "x", repository });
    expect(result).toMatchObject({ success: true, skipped: true, errors: [] });
  });
});
