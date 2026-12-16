import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourceType } from "../../../../domain/resource-types";
import {
  DOMAIN_EVENT_KINDS,
  DomainEventPublisher,
  insightPushToDomainEvent,
  publishDomainEvent,
  setDomainEventPublisher,
} from "../../../../infrastructure/events/DomainEventPublisher";
import { toCloudEvent } from "../../../../infrastructure/events/EventEnvelope";

afterEach(() => setDomainEventPublisher(undefined));

describe("DomainEventPublisher", () => {
  it("stores then notifies, producing a mutation.completed CloudEvent", async () => {
    const order: string[] = [];
    const store = {
      storeEvent: vi.fn(async () => {
        order.push("store");
        return 1;
      }),
    };
    const notifier = { notifySubscribers: vi.fn(async () => void order.push("notify")) };
    const publisher = new DomainEventPublisher(
      store,
      notifier,
      () => new Date("2026-03-01T00:00:00Z")
    );
    const event = await publisher.publish({
      kind: DOMAIN_EVENT_KINDS.mutationCompleted,
      resourceType: ResourceType.ISSUE,
      resourceId: "issue_number:acme/api#42",
      subject: "acme/api#42",
      data: { tool: "manage_issues", action: "update" },
    });
    expect(order).toEqual(["store", "notify"]);
    expect(toCloudEvent(event)).toMatchObject({
      type: "io.github.mcp-project-manager.mutation.completed",
      subject: "acme/api#42",
      time: "2026-03-01T00:00:00.000Z",
    });
  });

  it("publishDomainEvent never fails the caller, even when the store is down", async () => {
    const store = { storeEvent: vi.fn(async () => Promise.reject(new Error("disk full"))) };
    setDomainEventPublisher(
      new DomainEventPublisher(store, { notifySubscribers: vi.fn() }, undefined)
    );
    await expect(
      publishDomainEvent({
        kind: "mutation.completed",
        resourceType: ResourceType.ISSUE,
        resourceId: "1",
        data: {},
      })
    ).resolves.toBeUndefined();
  });

  it("publishDomainEvent resolves undefined when the events surface is not running", async () => {
    await expect(
      publishDomainEvent({
        kind: "mutation.completed",
        resourceType: ResourceType.ISSUE,
        resourceId: "1",
        data: {},
      })
    ).resolves.toBeUndefined();
  });

  it("carries the whole insight, with its next actions, in insight events", () => {
    const insight = {
      id: "stuck_issue:issue:acme/api#7",
      type: "stuck_issue",
      family: "flow",
      severity: "high",
      score: 66,
      subject: { kind: "issue", ref: "acme/api#7" },
      next: [{ tool: "manage_issues", args: {}, why: "x" }],
    };
    const input = insightPushToDomainEvent({
      kind: "insight.worsened",
      insight: insight as never,
      previousScore: 40,
    });
    expect(input).toMatchObject({
      kind: "insight.worsened",
      repo: "acme/api",
      source: "system",
      data: { previousScore: 40, insight: { next: [{ tool: "manage_issues" }] } },
      metadata: { severity: "high", score: 66 },
    });
  });

  it("maps a resolved insight to an insight.resolved event, with or without the insight", () => {
    const insight = {
      id: "stuck_issue:issue:acme/api#7",
      type: "stuck_issue",
      family: "flow_blockers",
      subject: { kind: "issue", ref: "acme/api#7" },
    };
    expect(
      insightPushToDomainEvent({
        kind: "insight.resolved",
        insightId: insight.id,
        insight: insight as never,
        previousScore: 55,
      })
    ).toMatchObject({
      kind: DOMAIN_EVENT_KINDS.insightResolved,
      subject: "acme/api#7",
      repo: "acme/api",
      data: { insightId: insight.id, previousScore: 55 },
    });
    expect(
      insightPushToDomainEvent({
        kind: "insight.resolved",
        insightId: insight.id,
        previousScore: 55,
      })
    ).toMatchObject({ kind: "insight.resolved", resourceId: insight.id });
  });
});
