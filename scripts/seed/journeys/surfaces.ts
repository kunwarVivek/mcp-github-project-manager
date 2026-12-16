import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { isRecord, type Json, type SeedClient } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { SseReader } from "../runtime/sse";
import { pollUntil, sleep } from "../runtime/util";
import { need } from "../state";
import {
  act,
  addToProject,
  agentRecord,
  arr,
  bodyWithCriteria,
  createIssue,
  dataOf,
  ensureLabel,
  int,
  rec,
  registerAgent,
  send,
  teardown,
} from "./support";

const JOURNEY = "surfaces";

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * A sibling server process with its HTTP listener on a free loopback port, waited on until
 * `/health` answers. `env` is layered over the seed's defaults (`HTTP_PORT`/`HTTP_HOST` are set
 * here); give it its own `CACHE_DIRECTORY` (single writer for the event log). The caller closes
 * the returned client.
 */
export async function startHttpSibling(
  ctx: SeedContext,
  env: Record<string, string>
): Promise<{ client: SeedClient; url: string }> {
  const port = await freePort();
  const client = await ctx.client.sibling({
    HTTP_PORT: String(port),
    HTTP_HOST: "127.0.0.1",
    SSE_ENABLED: "true",
    ...env,
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    await pollUntil(
      "the HTTP listener answers /health",
      async () => {
        try {
          return (await fetch(`${url}/health`)).status;
        } catch {
          return 0;
        }
      },
      (status) => status === 200,
      { timeoutMs: 30_000, everyMs: 1_000 }
    );
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
  return { client, url };
}

/**
 * Role: platform operator wiring the HTTP surfaces: signed GitHub webhooks, the remote /mcp
 * endpoint and the AG-UI state stream. A sibling server process runs the built product with the
 * HTTP features on, on a free loopback port and its own cache directory (single writer for its
 * event log); the journey drives it like GitHub, a remote MCP client and a dashboard would.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["labels-milestones", "project", "work-breakdown"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const prd = need(ctx.shared, "work.prd");
    const runLabel = `journey:${JOURNEY}-${ctx.runId}`;
    const secret = randomBytes(16).toString("hex");
    const token = randomBytes(16).toString("hex");
    const cacheDir = mkdtempSync(join(tmpdir(), "seed-surfaces-"));
    const held: { agentId: string; taskId: string }[] = [];
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    const closers: Array<() => Promise<void>> = [];
    let sibling: SeedClient | undefined;

    try {
      const base = await j.step(
        "setup: the built server with webhooks, /mcp and AG-UI on a free port",
        async () => {
          const started = await startHttpSibling(ctx, {
            WEBHOOK_SECRET: secret,
            EVENTS_AUTH_TOKEN: token,
            MCP_HTTP_ENABLED: "true",
            AGUI_ENABLED: "true",
            AGUI_DEBOUNCE_MS: "200",
            PROJECT_ID: projectId,
            CACHE_DIRECTORY: cacheDir,
            // This journey sends many requests in a burst; the limiter has its own journey.
            HTTP_RATE_LIMIT: "100000",
          });
          sibling = started.client;
          closers.push(() => started.client.close());
          return started.url;
        }
      );
      j.expect(base, "the HTTP server did not start; the surfaces cannot be exercised");
      const auth = { Authorization: `Bearer ${token}` };
      const repoFull = `${ctx.owner}/${ctx.repo}`;
      const subject = `${repoFull}#${prd.number}`;

      const events = async (): Promise<Json[]> => {
        const res = await fetch(`${base}/events/recent?limit=100`, { headers: auth });
        if (res.status !== 200) throw new Error(`GET /events/recent -> ${res.status}`);
        const body = rec(await res.json(), "events/recent");
        return arr(body.events, "events").map((e, i) => rec(e, `events[${i}]`));
      };

      await j.step(
        "inbound auth: /events needs the token, /health answers anonymously",
        async () => {
          j.equal((await fetch(`${base}/health`)).status, 200, "/health is anonymous");
          j.equal(
            (await fetch(`${base}/events/recent`)).status,
            401,
            "/events/recent without a token is 401"
          );
          j.equal(
            (await fetch(`${base}/events/recent`, { headers: { Authorization: "Bearer wrong" } }))
              .status,
            401,
            "a wrong token is 401"
          );
          j.equal(
            (await fetch(`${base}/events/recent`, { headers: auth })).status,
            200,
            "the token is accepted"
          );
        }
      );

      // ---- signed webhooks ----------------------------------------------------
      const stream = await j.step("an SSE client subscribes and listens", async () => {
        const clientId = `seed-${ctx.runId}`;
        const sub = await fetch(`${base}/events/subscribe`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, filters: [], transport: "sse" }),
        });
        j.equal(sub.status, 201, "subscribe answers 201");
        const outbound = await fetch(`${base}/events/subscribe`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId: `${clientId}-hook`,
            transport: "webhook",
            endpoint: "https://example.com/hook",
          }),
        });
        j.equal(outbound.status, 400, "the outbound webhook transport is gone: 400");
        const reader = await SseReader.open(`${base}/events/stream?clientId=${clientId}`, {
          headers: auth,
        });
        closers.push(() => reader.close());
        await reader.waitFor(
          "the stream says it is connected",
          (f) => f.event === "connected",
          10_000
        );
        return reader;
      });

      const deliver = async (
        eventType: string,
        payload: unknown,
        options: { delivery?: string; signature?: string } = {}
      ) => {
        const body = JSON.stringify(payload);
        const signature =
          options.signature ??
          `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
        const res = await fetch(`${base}/webhooks/github`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-GitHub-Event": eventType,
            "X-GitHub-Delivery":
              options.delivery ?? `seed-${ctx.runId}-${randomBytes(4).toString("hex")}`,
            "X-Hub-Signature-256": signature,
          },
          body,
        });
        return { status: res.status, body: rec(await res.json(), "webhook reply") };
      };
      const issuePayload = (repository: string, number: number, action = "opened") => ({
        action,
        issue: {
          id: 7_000_000_000 + number,
          number,
          title: `Seed webhook issue [${ctx.runId}]`,
          state: "open",
          html_url: `https://github.com/${repository}/issues/${number}`,
          user: { login: "seed" },
          labels: [],
        },
        repository: { full_name: repository },
        sender: { login: "seed" },
      });

      await j.step(
        "a signed ping is acknowledged 200 and skipped, a forged signature is 401",
        async () => {
          const ping = await deliver("ping", {
            zen: "Keep it logically awesome.",
            hook_id: 1,
            repository: { full_name: repoFull },
          });
          j.equal(ping.status, 200, "ping is 200 (GitHub disables hooks that fail)");
          j.equal(ping.body.skipped, true, "ping is skipped, nothing is stored");
          const forged = await deliver("issues", issuePayload(repoFull, prd.number), {
            signature: "sha256=00",
          });
          j.equal(forged.status, 401, "a forged signature is 401");
        }
      );

      const delivery = `seed-${ctx.runId}-issues-opened`;
      await j.step(
        "a signed issues event is stored and streamed with the owner/repo#N subject; a redelivery is deduplicated",
        async () => {
          const first = await deliver("issues", issuePayload(repoFull, prd.number), { delivery });
          j.equal(first.status, 200, "the delivery is accepted");
          j.equal(first.body.eventsGenerated, 1, "one event is generated");

          const stored = (await events()).filter((e) => e.subject === subject);
          j.expect(stored.length >= 1, `GET /events/recent lacks an event about ${subject}`);
          j.expect(
            stored.every((e) => e.source !== undefined) && stored[0]?.type !== undefined,
            "the stored event is a CloudEvent with a source and a type"
          );

          const frame = await stream?.waitFor(
            `the SSE client receives the event about ${subject}`,
            (f) => f.event === "event" && isRecord(f.data) && f.data.subject === subject,
            15_000
          );
          j.expect(frame !== undefined, "the stream delivered nothing");

          const again = await deliver("issues", issuePayload(repoFull, prd.number), { delivery });
          j.equal(again.status, 200, "a redelivery is still 200");
          j.equal(again.body.deduplicated, true, "a redelivery is reported as deduplicated");
          const after = (await events()).filter((e) => e.subject === subject);
          j.equal(after.length, stored.length, "a redelivery stores nothing new");
        }
      );

      await j.step(
        "a signed event for a repository outside the allow-list is acknowledged and dropped",
        async () => {
          const foreign = "someone-else/private-repo";
          const reply = await deliver("issues", issuePayload(foreign, 4242));
          j.equal(reply.status, 200, "a foreign repository is acknowledged, not rejected");
          j.equal(reply.body.skipped, true, "it is skipped");
          j.equal(reply.body.reason, "repository_not_allowed", "with the reason");
          j.expect(
            !(await events()).some((e) => String(e.subject).startsWith(foreign)),
            "nothing about the foreign repository may be stored"
          );
          await sleep(500);
          j.expect(
            !stream?.frames.some(
              (f) => isRecord(f.data) && String(f.data.subject).startsWith(foreign)
            ),
            "nothing about the foreign repository may be streamed"
          );
        }
      );

      // ---- /mcp parity --------------------------------------------------------
      await j.step(
        "/mcp serves the same tools as stdio, and an agent is bound to the principal that registered it",
        async () => {
          const remote = new Client({ name: "seed-remote", version: "1.0.0" });
          await remote.connect(
            new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
              requestInit: { headers: auth },
            })
          );
          closers.push(() => remote.close());
          const names = (list: { tools: Array<{ name: string }> }) =>
            list.tools.map((t) => t.name).sort();
          const http = names(await remote.listTools());
          const stdio = names(await ctx.client.mcp.listTools());
          j.equal(http.length, 21, "/mcp lists the 21 compound tools");
          j.equal(http, stdio, "/mcp and stdio list the same tools");

          const call = async (name: string, args: Json) => {
            const res = await remote.callTool({ name, arguments: args });
            const first: unknown = Array.isArray(res.content) ? res.content[0] : undefined;
            const text = isRecord(first) && typeof first.text === "string" ? first.text : "";
            return { isError: res.isError === true, text };
          };
          const mine = await call("agent_work", {
            action: "register",
            name: `${JOURNEY}-remote-${ctx.runId}`,
            role: "engineer",
            runtime: "claude-code",
            capabilities: [],
          });
          j.expect(!mine.isError, `registering over /mcp failed: ${mine.text}`);
          const remoteAgent = (JSON.parse(mine.text) as { data?: { id?: string } }).data?.id;
          j.expect(
            remoteAgent !== undefined,
            `the remote registration returned no agent id: ${mine.text.slice(0, 300)}`
          );
          if (!remoteAgent) return;
          agentIds.push(remoteAgent);
          const own = await call("agent_work", { action: "get_my_state", agentId: remoteAgent });
          j.expect(!own.isError, `a caller may act as the agent it registered: ${own.text}`);

          const stdioAgent = await registerAgent(ctx, JOURNEY, "stdio", "engineer");
          agentIds.push(stdioAgent.agentId);
          const foreign = await call("agent_work", {
            action: "get_my_state",
            agentId: stdioAgent.agentId,
          });
          // Reported separately: a shared-secret (EVENTS_AUTH_TOKEN) caller carries no principal.
          await j.step(
            "principal binding: a remote caller cannot act as an agent registered over stdio",
            async () => {
              j.expect(
                foreign.isError &&
                  /agent-ownership|PolicyDenied|owner|principal/i.test(foreign.text),
                `a remote caller must not act as an agent registered over stdio: ${foreign.text}`
              );
            }
          );
          const viaStdio = await send(ctx, "agent_work", {
            action: "get_my_state",
            agentId: remoteAgent,
          });
          j.expect(!viaStdio.isError, "stdio is unchanged: it may act as any agent");
          j.expect(
            (await agentRecord(ctx, remoteAgent)) !== undefined,
            "the remote agent is in the shared registry"
          );
        }
      );

      // ---- AG-UI ---------------------------------------------------------------
      await j.step("AG-UI: a snapshot first, then one STATE_DELTA after a checkout", async () => {
        await ensureLabel(ctx, runLabel, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
        const worker = await registerAgent(ctx, JOURNEY, "agui", "engineer");
        agentIds.push(worker.agentId);
        const issue = await createIssue(
          ctx,
          JOURNEY,
          "agui-task",
          "Surface task: dashboard delta",
          bodyWithCriteria("AG-UI journey fixture."),
          [runLabel]
        );
        issueNumbers.push(issue.number);
        await addToProject(ctx, JOURNEY, [issue]);

        const agui = await SseReader.open(`${base}/agui`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify({
            threadId: `seed-${ctx.runId}`,
            runId: `run-${ctx.runId}`,
            state: {},
            messages: [],
            tools: [],
            context: [],
            forwardedProps: { role: "orchestrator", projectId },
          }),
        });
        closers.push(() => agui.close());
        const type = (f: { data: unknown }) => (isRecord(f.data) ? f.data.type : undefined);
        await agui.waitFor("RUN_STARTED", (f) => type(f) === "RUN_STARTED", 15_000);
        const snapshot = await agui.waitFor(
          "STATE_SNAPSHOT",
          (f) => type(f) === "STATE_SNAPSHOT",
          60_000
        );
        const state = rec(rec(snapshot.data, "snapshot frame").snapshot, "dashboard state");
        j.equal(state.projectId, projectId, "the snapshot is about the project");
        j.equal(state.role, "orchestrator", "the snapshot is for the role");

        // The mutation goes through the sibling server: its dashboard hears its own tool events.
        const sctx = { ...ctx, client: sibling as SeedClient };
        const claim = dataOf(
          await act(sctx, "agent_work", {
            action: "checkout_task",
            agentId: worker.agentId,
            projectId,
            labels: [runLabel],
            strategy: "oldest_first",
          }),
          "checkout"
        );
        held.push({ agentId: worker.agentId, taskId: String(claim.issueNumber) });
        j.equal(claim.issueNumber, issue.number, "the sibling server handed out the fixture");

        const delta = await agui.waitFor(
          "STATE_DELTA after the checkout",
          (f) => type(f) === "STATE_DELTA",
          45_000
        );
        const ops = arr(rec(delta.data, "delta frame").delta, "delta").map((o, i) =>
          rec(o, `delta[${i}]`)
        );
        j.expect(ops.length >= 1, "the delta carries at least one patch operation");
        for (const op of ops) {
          j.expect(
            ["add", "remove", "replace"].includes(String(op.op)) && typeof op.path === "string",
            `a delta operation is an RFC 6902 add/remove/replace with a path: ${JSON.stringify(op)}`
          );
        }
        ctx.log(`AG-UI delta paths: ${ops.map((o) => String(o.path)).join(", ")}`);
        const domain = agui.frames.find(
          (f) => type(f) === "CUSTOM" && isRecord(f.data) && f.data.name === "domain_event"
        );
        j.expect(domain !== undefined, "a domain_event frame precedes the delta");
        j.expect(int(ops.length, "ops") >= 1, "ops counted");
      });
    } finally {
      await j.step(
        "teardown: close streams, stop the sibling server, release claims, deregister agents",
        async () => {
          for (const close of closers.reverse()) await close().catch(() => undefined);
          rmSync(cacheDir, { recursive: true, force: true });
          await teardown(ctx, held, agentIds, issueNumbers);
        }
      );
    }
  },
});
