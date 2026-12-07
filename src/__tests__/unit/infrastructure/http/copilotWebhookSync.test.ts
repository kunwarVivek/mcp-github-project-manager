import { createHmac } from "node:crypto";
import nock from "nock";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { domainEventBus } from "../../../../domain/events/DomainEventBus";
import { registerCopilotWebhookSync } from "../../../../infrastructure/agent/CopilotWebhookSync";
import type { EventStore } from "../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import type { ILogger } from "../../../../infrastructure/logger/index";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";
import type { CopilotWorkerService } from "../../../../services/agent/CopilotWorkerService";

const SECRET = "whsec-test";
const logger: ILogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as ILogger;

const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const pullRequest = (
  action: string,
  over: { login?: string; body?: string; repo?: string; number?: number } = {}
) =>
  JSON.stringify({
    action,
    repository: { full_name: over.repo ?? "acme/app" },
    pull_request: {
      id: 9001,
      number: over.number ?? 7,
      title: "Add login",
      body: over.body ?? "Fixes #42",
      user: { login: over.login ?? "Copilot" },
      merged: action === "closed",
    },
  });

describe("Copilot webhook-driven sync", () => {
  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
    // The webhook route admits only the configured repository and the allow-list.
    vi.stubEnv("GITHUB_REPO_ALLOWLIST", "acme/*");
  });
  afterAll(() => {
    nock.disableNetConnect();
    vi.unstubAllEnvs();
  });

  const servers: HttpServer[] = [];
  const unsubscribers: Array<() => void> = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
    for (const u of unsubscribers.splice(0)) u();
  });

  async function start() {
    const sync = vi.fn(async () => ({ ok: true as const, failures: [], applied: [] }));
    unsubscribers.push(
      registerCopilotWebhookSync({
        copilot: { sync } as unknown as Pick<CopilotWorkerService, "sync">,
        repository: "acme/app",
        logger,
      })
    );
    const server = new HttpServer(
      new GitHubWebhookHandler(SECRET, false, logger),
      {
        on: vi.fn(),
        notifySubscribers: vi.fn(async () => {}),
      } as unknown as EventSubscriptionManager,
      { storeEvents: vi.fn(async () => {}) } as unknown as EventStore,
      { port: 0, enableSSE: false, trustedProxies: [], allowedOrigins: "" },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog
    );
    await server.start();
    servers.push(server);
    const url = `http://127.0.0.1:${server.getStatus().port}/webhooks/github`;
    const deliver = (body: string, signature = sign(body)) =>
      fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": `d-${Math.random()}`,
          "x-hub-signature-256": signature,
        },
        body,
      });
    return { sync, deliver };
  }

  it.each(["opened", "ready_for_review", "closed"])(
    "syncs the linked issue when Copilot's PR is %s",
    async (action) => {
      const { sync, deliver } = await start();
      const res = await deliver(pullRequest(action));
      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(sync).toHaveBeenCalledWith(42));
    }
  );

  it("never syncs on an unsigned or wrongly signed delivery", async () => {
    const { sync, deliver } = await start();
    const body = pullRequest("closed");
    expect((await deliver(body, sign(body, "attacker"))).status).toBe(401);
    expect((await deliver(body, "")).status).toBe(401);
    await new Promise((r) => setTimeout(r, 50));
    expect(sync).not.toHaveBeenCalled();
  });

  it("ignores pull requests that humans authored, other actions, other repositories and PRs that link no issue", async () => {
    const { sync, deliver } = await start();
    await deliver(pullRequest("opened", { login: "alice" }));
    await deliver(pullRequest("labeled"));
    await deliver(pullRequest("opened", { repo: "acme/other" }));
    await deliver(pullRequest("opened", { body: "no link here" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(sync).not.toHaveBeenCalled();
  });

  it("syncs every issue the PR closes, and keeps going when one sync throws", async () => {
    const sync = vi
      .fn<(n: number) => Promise<{ ok: true; failures: never[]; applied: never[] }>>()
      .mockRejectedValueOnce(new Error("github down"))
      .mockResolvedValue({ ok: true, failures: [], applied: [] });
    unsubscribers.push(
      registerCopilotWebhookSync({
        copilot: { sync } as unknown as Pick<CopilotWorkerService, "sync">,
        repository: "acme/app",
        logger,
      })
    );
    const { copilotPullRequestEventOf } = await import(
      "../../../../infrastructure/events/copilotPullRequest"
    );
    const event = copilotPullRequestEventOf(
      JSON.parse(pullRequest("closed", { body: "Closes #1\nresolves #2, fixes #1" }))
    );
    expect(event?.data.issueNumbers).toEqual([1, 2]);
    if (event) await domainEventBus.publishAsync(event);
    expect(sync.mock.calls.map((c) => c[0])).toEqual([1, 2]);
  });
});
