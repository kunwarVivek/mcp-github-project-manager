import { createHmac } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { domainEventBus } from "../../../../../domain/events/DomainEventBus";
import { ResourceType } from "../../../../../domain/resource-types";
import { EventStore } from "../../../../../infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../../../../../infrastructure/events/EventSubscriptionManager";
import { GitHubWebhookHandler } from "../../../../../infrastructure/events/GitHubWebhookHandler";
import type {
  HttpRouteContext,
  HttpRouteDeps,
} from "../../../../../infrastructure/http/routes/types";
import { webhookRoutes } from "../../../../../infrastructure/http/routes/webhooks";

const SECRET = "whsec-test";
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const repository = { full_name: "acme/app" };

const sign = (body: string) =>
  `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

describe("POST /webhooks/github", () => {
  let dir: string;
  let store: EventStore;
  let subs: EventSubscriptionManager;
  let allow: string[];
  let route: ReturnType<typeof webhookRoutes>[number];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "webhook-route-"));
    store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 100 }, logger);
    subs = new EventSubscriptionManager(logger);
    allow = ["acme/app"];
    const deps = {
      webhookHandler: new GitHubWebhookHandler(SECRET, false, logger),
      subscriptionManager: subs,
      eventStore: store,
      logger,
      securityLog: { record: vi.fn() },
    } as unknown as HttpRouteDeps;
    [route] = webhookRoutes(deps, () => allow);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function deliver(
    eventType: string,
    payload: unknown,
    opts: { delivery?: string; rawBody?: string; signature?: string } = {}
  ): Promise<Reply> {
    const body = opts.rawBody ?? JSON.stringify(payload);
    let reply: Reply | undefined;
    const ctx = {
      clientIp: "127.0.0.1",
      readRawBody: async () => Buffer.from(body, "utf8"),
      json: (status: number, data: Record<string, unknown>) => {
        reply = { status, body: data };
      },
      error: (status: number, message: string) => {
        reply = { status, body: { error: message } };
      },
    } as unknown as HttpRouteContext;
    const req = {
      headers: {
        "content-type": "application/json",
        "x-github-event": eventType,
        "x-github-delivery": opts.delivery ?? `d-${Math.random()}`,
        "x-hub-signature-256": opts.signature ?? sign(body),
      },
    };
    await route.handle(req as never, {} as never, ctx);
    if (!reply) throw new Error("route wrote no response");
    return reply;
  }

  const stored = async () => (await store.getEventsPage({ limit: 100 })).events;

  describe("deliveries with nothing to record", () => {
    it("acknowledges GitHub's signed ping with 200 skipped", async () => {
      const res = await deliver("ping", {
        zen: "Keep it logically awesome.",
        hook_id: 1,
        repository,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, skipped: true, eventsGenerated: 0 });
      expect(await stored()).toEqual([]);
    });

    it.each(["push", "release", "workflow_run", "issue_comment"])(
      "acknowledges an unhandled %s event with 200 instead of failing the delivery",
      async (type) => {
        const res = await deliver(type, { action: "created", repository });
        expect(res.status).toBe(200);
        expect(res.body.skipped).toBe(true);
      }
    );
  });

  describe("a delivery is remembered only once it is stored", () => {
    const labeled = {
      action: "labeled",
      issue: { id: 101, number: 12, title: "Flaky deploy" },
      repository,
    };

    it("answers 5xx when the store fails and processes the same delivery id on retry", async () => {
      const real = store.storeEvents.bind(store);
      const failing = vi.spyOn(store, "storeEvents").mockRejectedValueOnce(new Error("disk full"));

      const first = await deliver("issues", labeled, { delivery: "d-retry" });
      expect(first.status).toBe(500);
      expect(await stored()).toEqual([]);

      failing.mockImplementation(real);
      const retry = await deliver("issues", labeled, { delivery: "d-retry" });
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ eventsGenerated: 1 });
      expect(await stored()).toHaveLength(1);
    });

    it("deduplicates a redelivery of a stored delivery id", async () => {
      await deliver("issues", labeled, { delivery: "d-once" });
      const again = await deliver("issues", labeled, { delivery: "d-once" });

      expect(again.body).toEqual({ success: true, deduplicated: true });
      expect(await stored()).toHaveLength(1);
    });

    it("keeps one event even when GitHub redelivers after a restart (new route instance)", async () => {
      await deliver("issues", labeled, { delivery: "d-restart" });
      // A restarted server has an empty dedupe set; the event ids derive from the delivery id.
      const deps = {
        webhookHandler: new GitHubWebhookHandler(SECRET, false, logger),
        subscriptionManager: subs,
        eventStore: store,
        logger,
        securityLog: { record: vi.fn() },
      } as unknown as HttpRouteDeps;
      [route] = webhookRoutes(deps, () => allow);
      await deliver("issues", labeled, { delivery: "d-restart" });

      expect(await stored()).toHaveLength(1);
    });

    it("acknowledges a signed delivery with an unusable payload shape as 200 skipped, never 400", async () => {
      const res = await deliver("projects_v2", { repository });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ skipped: "invalid_payload_structure" });
      expect(await stored()).toEqual([]);
    });

    it("still answers 400 for malformed JSON and 401 for a bad signature", async () => {
      const bad = await deliver("issues", undefined, {
        rawBody: "{not json",
        signature: undefined,
      });
      expect(bad.status).toBe(400);
      const forged = await deliver("issues", labeled, { signature: "sha256=00" });
      expect(forged.status).toBe(401);
    });
  });

  describe("repository filter", () => {
    const issue = (full_name: string) => ({
      action: "opened",
      issue: { id: 1, number: 1 },
      repository: { full_name },
    });

    it("acknowledges and drops a signed delivery for a repository outside the allow-list", async () => {
      const notify = vi.spyOn(subs, "notifySubscribers");
      const res = await deliver("issues", issue("other-org/secret"));

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ skipped: true, reason: "repository_not_allowed" });
      expect(await stored()).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
    });

    it("keeps the configured repository and every repository the allow-list names", async () => {
      allow = ["acme/app", "acme-labs/*"];
      expect((await deliver("issues", issue("acme/app"))).body.eventsGenerated).toBe(1);
      expect((await deliver("issues", issue("Acme-Labs/tools"))).body.eventsGenerated).toBe(1);
      expect((await deliver("issues", issue("acme/other"))).body.skipped).toBe(true);
    });

    it("filters organization-level project events by their owner", async () => {
      const item = (login: string) => ({
        action: "edited",
        organization: { login },
        projects_v2_item: {
          content_node_id: "I_1",
          project_node_id: "PVT_1",
          content_type: "Issue",
        },
      });
      expect((await deliver("projects_v2_item", item("acme"))).body.eventsGenerated).toBe(1);
      expect((await deliver("projects_v2_item", item("rival"))).body.skipped).toBe(true);
    });
  });

  describe("pool signals reach the domain event bus only for stored, in-scope deliveries", () => {
    it("publishes a pr_merged signal naming the PR and the issues it closes", async () => {
      const seen: unknown[] = [];
      const off = domainEventBus.subscribeByNameAsync("PoolWebhookSignal", async (e) => {
        seen.push((e as { data: unknown }).data);
      });
      try {
        await deliver("pull_request", {
          action: "closed",
          repository,
          pull_request: { id: 9, number: 7, merged: true, body: "Fixes #42" },
        });
        await deliver("pull_request", {
          action: "closed",
          repository: { full_name: "other/repo" },
          pull_request: { id: 9, number: 8, merged: true, body: "Fixes #1" },
        });
      } finally {
        off();
      }
      expect(seen).toEqual([
        expect.objectContaining({
          signal: "pr_merged",
          repository: "acme/app",
          prNumbers: [7],
          issueNumbers: [42],
        }),
      ]);
    });
  });

  it("stores events under the stable owner/repo#N subject and the pull_request type", async () => {
    await deliver("pull_request", {
      action: "opened",
      repository,
      pull_request: { id: 555, number: 7, title: "Add login" },
    });
    const prs = (await store.getEventsPage({ resourceType: ResourceType.PULL_REQUEST })).events;

    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ resourceId: "acme/app#7", subject: "acme/app#7" });
  });
});
