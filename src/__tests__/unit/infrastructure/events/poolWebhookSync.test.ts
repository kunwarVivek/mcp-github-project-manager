import { afterEach, describe, expect, it, vi } from "vitest";
import { domainEventBus } from "../../../../domain/events/DomainEventBus";
import type { DomainEventInput } from "../../../../infrastructure/events/DomainEventPublisher";
import { registerPoolWebhookSync } from "../../../../infrastructure/events/PoolWebhookSync";
import { poolSignalEventOf } from "../../../../infrastructure/events/poolSignal";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const repository = { full_name: "acme/app" };

describe("poolSignalEventOf", () => {
  it("reads a merged PR with the issues its body closes", () => {
    const event = poolSignalEventOf("pull_request", {
      action: "closed",
      repository,
      pull_request: { number: 7, merged: true, body: "Closes #1\nfixes #2, resolves #1" },
    });
    expect(event?.data).toMatchObject({
      signal: "pr_merged",
      repository: "acme/app",
      prNumbers: [7],
      issueNumbers: [1, 2],
    });
  });

  it("tells an abandoned PR from a merged one", () => {
    const event = poolSignalEventOf("pull_request", {
      action: "closed",
      repository,
      pull_request: { number: 7, merged: false, body: "Fixes #1" },
    });
    expect(event?.data.signal).toBe("pr_closed");
  });

  it("reads a review verdict and a finished check run with the PRs it gates", () => {
    expect(
      poolSignalEventOf("pull_request_review", {
        action: "submitted",
        repository,
        pull_request: { number: 7, body: "Fixes #1" },
        review: { state: "CHANGES_REQUESTED" },
      })?.data
    ).toMatchObject({ signal: "pr_review", reviewState: "changes_requested", issueNumbers: [1] });

    expect(
      poolSignalEventOf("check_run", {
        action: "completed",
        repository,
        check_run: { conclusion: "failure", pull_request: null, pull_requests: [{ number: 7 }] },
      })?.data
    ).toMatchObject({ signal: "check_result", prNumbers: [7], conclusion: "failure" });
  });

  it("ignores everything that cannot move a task", () => {
    expect(
      poolSignalEventOf("pull_request", {
        action: "opened",
        repository,
        pull_request: { number: 1 },
      })
    ).toBeUndefined();
    expect(poolSignalEventOf("issues", { action: "closed", repository })).toBeUndefined();
    expect(
      poolSignalEventOf("check_run", {
        action: "completed",
        repository,
        check_run: { pull_requests: [] },
      })
    ).toBeUndefined();
    expect(
      poolSignalEventOf("pull_request", {
        action: "closed",
        pull_request: { number: 1, merged: true },
      })
    ).toBeUndefined();
  });
});

describe("registerPoolWebhookSync", () => {
  const unsubscribe: Array<() => void> = [];
  afterEach(() => {
    for (const off of unsubscribe.splice(0)) off();
  });

  function start(publish: (input: DomainEventInput) => Promise<unknown>) {
    const invalidate = vi.fn();
    unsubscribe.push(registerPoolWebhookSync({ snapshots: { invalidate }, logger, publish }));
    return invalidate;
  }

  const merged = () =>
    poolSignalEventOf("pull_request", {
      action: "closed",
      repository,
      pull_request: { number: 7, merged: true, body: "Fixes #42" },
    });

  it("drops the live-state memo and announces pool.pr_merged naming the PR and its tasks", async () => {
    const published: DomainEventInput[] = [];
    const invalidate = start(async (input) => void published.push(input));

    const event = merged();
    if (!event) throw new Error("no signal");
    domainEventBus.publish(event);
    await vi.waitFor(() => expect(published).toHaveLength(1));

    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(published[0]).toMatchObject({
      kind: "pool.pr_merged",
      subject: "acme/app#7",
      repo: "acme/app",
      source: "system",
      metadata: { prNumbers: [7], issueNumbers: [42] },
    });
  });

  it("still refreshes live state when the stream is unavailable", async () => {
    const publish = vi.fn(async () => {
      throw new Error("store down");
    });
    const invalidate = start(publish);

    const event = merged();
    if (!event) throw new Error("no signal");
    domainEventBus.publish(event);
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());

    expect(invalidate).toHaveBeenCalled();
  });

  it("announces CI results as pool.checks_completed", async () => {
    const published: DomainEventInput[] = [];
    start(async (input) => void published.push(input));
    const event = poolSignalEventOf("check_suite", {
      action: "completed",
      repository,
      check_suite: { conclusion: "success", pull_requests: [{ number: 7 }] },
    });
    if (!event) throw new Error("no signal");
    domainEventBus.publish(event);
    await vi.waitFor(() => expect(published).toHaveLength(1));

    expect(published[0]).toMatchObject({
      kind: "pool.checks_completed",
      metadata: { conclusion: "success" },
    });
  });
});
