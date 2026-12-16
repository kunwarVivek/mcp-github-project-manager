import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { GitHubRestError, gh, githubToken } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil } from "../runtime/util";
import {
  act,
  agentRecord,
  arr,
  dataOf,
  expectCode,
  int,
  listPage,
  outcome,
  rec,
  registerAgent,
  send,
  str,
  teardown,
} from "./support";
import { startHttpSibling } from "./surfaces";

const JOURNEY = "policy-allowlist";
const DEFAULT_REPO_2 = "mcp-gpm-e2e-scratch-2";

/**
 * Role: platform operator running one server for more than one repository.
 * `GITHUB_REPO_ALLOWLIST` widens what a call (and a webhook) may target; nothing outside it is
 * reachable, and each repository keeps its own agent registry. Needs a second scratch repository
 * (`SEED_GITHUB_REPO_2`, default `mcp-gpm-e2e-scratch-2`) under the same owner; the journey FAILS,
 * saying how to create it, when it is missing.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["preflight"],
  tiers: ["full"],
  async run(ctx: SeedContext, j: JourneyRunner) {
    const repo2 = process.env.SEED_GITHUB_REPO_2 || DEFAULT_REPO_2;
    const repo1Full = `${ctx.owner}/${ctx.repo}`;
    const repo2Full = `${ctx.owner}/${repo2}`;
    // A repository that does not exist: a request for it would be a 404, so a REPO_NOT_ALLOWED
    // answer proves the refusal came before any GitHub request.
    const ghostRepo = `seed-not-allowed-${ctx.runId}`;
    const ghostFull = `${ctx.owner}/${ghostRepo}`;
    const secret = randomBytes(16).toString("hex");
    const token = randomBytes(16).toString("hex");
    const dirs: string[] = [];
    const closers: Array<() => Promise<void>> = [];
    const repo2Issues: number[] = [];
    const repo1Agents: string[] = [];
    const repo2Agents: string[] = [];
    const scratch = (): string => {
      const dir = mkdtempSync(join(tmpdir(), "seed-allowlist-"));
      dirs.push(dir);
      return dir;
    };

    let base = "";
    let allowServer: SeedContext | undefined;
    let secondServer: SeedContext | undefined;

    try {
      const exists = await j.step(
        `the second scratch repository ${repo2Full} exists and has issues enabled`,
        async () => {
          try {
            const info = rec(
              await gh(await githubToken(), "GET", `/repos/${ctx.owner}/${repo2}`),
              "repository"
            );
            j.expect(
              info.has_issues === true,
              `${repo2Full} has issues disabled: enable them in the repository settings`
            );
            j.expect(info.archived !== true, `${repo2Full} is archived`);
            return true;
          } catch (error) {
            if (
              error instanceof GitHubRestError &&
              (error.status === 404 || error.status === 403)
            ) {
              throw new Error(
                `The second scratch repository ${repo2Full} is not reachable (${error.status}). ` +
                  `Create it once, with a commit so the agent registry branch can be made: ` +
                  `\`gh repo create ${repo2Full} --private --add-readme\`, then rerun. ` +
                  `Use SEED_GITHUB_REPO_2=<name> to point at another repository under ${ctx.owner}.`
              );
            }
            throw error;
          }
        }
      );
      if (!exists) return;

      const allow = await j.step(
        "setup: a server allow-listing the second repository, with webhooks on a free port",
        async (): Promise<SeedContext> => {
          const started = await startHttpSibling(ctx, {
            GITHUB_REPO_ALLOWLIST: repo2Full,
            WEBHOOK_SECRET: secret,
            EVENTS_AUTH_TOKEN: token,
            CACHE_DIRECTORY: scratch(),
            AUDIT_LOG_PATH: join(scratch(), "mutations.jsonl"),
          });
          closers.push(() => started.client.close());
          base = started.url;
          return { ...ctx, client: started.client };
        }
      );
      const second = await j.step(
        "setup: a server whose own repository is the second one",
        async () => {
          const client = await ctx.client.sibling({
            GITHUB_REPO: repo2,
            CACHE_DIRECTORY: scratch(),
            AUDIT_LOG_PATH: join(scratch(), "mutations.jsonl"),
          });
          closers.push(() => client.close());
          return { ...ctx, client };
        }
      );
      allowServer = allow;
      secondServer = second;
      if (!allow || !second) return;
      const allowCtx = allow;
      const secondCtx = second;
      const issueTitle = `Seed allow-list probe [${ctx.runId}]`;
      let issueNumber = 0;

      // ---- a call with `repo` lands in that repository ------------------------------------
      await j.step(
        "manage_issues create with owner/repo lands in the allow-listed repository, verified by REST",
        async () => {
          const created = dataOf(
            await act(allowCtx, "manage_issues", {
              action: "create",
              title: issueTitle,
              description: `Seed run ${ctx.runId}, journey ${JOURNEY}: lives in ${repo2Full}.`,
              owner: ctx.owner,
              repo: repo2,
            }),
            "create in repo 2"
          );
          issueNumber = int(created.number, "issue number");
          repo2Issues.push(issueNumber);

          const rest = await githubToken();
          const there = rec(
            await gh(rest, "GET", `/repos/${ctx.owner}/${repo2}/issues/${issueNumber}`),
            "issue in repo 2"
          );
          j.equal(there.title, issueTitle, "GitHub has the issue in the second repository");
          j.expect(
            String(there.html_url).includes(`/${repo2}/issues/`),
            `the issue URL names the second repository: ${String(there.html_url)}`
          );
          const recent = arr(
            await gh(rest, "GET", `/repos/${ctx.owner}/${ctx.repo}/issues?state=all&per_page=50`),
            "issues of repo 1"
          );
          j.expect(
            !recent.some((i) => rec(i, "issue").title === issueTitle),
            "the issue must not also appear in the configured repository"
          );

          const listed = listPage(
            (
              await allowCtx.client.call("manage_issues", {
                action: "list",
                owner: ctx.owner,
                repo: repo2,
                status: "open",
                limit: 30,
              })
            ).data,
            "issues of repo 2"
          );
          j.expect(
            listed.items.some((i) => i.number === issueNumber),
            "list with the same owner/repo reads it back"
          );
          // The configured repository stays reachable without the parameter.
          listPage(
            (await allowCtx.client.call("manage_issues", { action: "list", limit: 1 })).data,
            "issues of the configured repository"
          );
        }
      );

      // ---- outside the list -----------------------------------------------------------------
      await j.step(
        "a repository outside the list is refused REPO_NOT_ALLOWED before any request is made",
        async () => {
          for (const target of [
            { owner: ctx.owner, repo: ghostRepo },
            { owner: "torvalds", repo: "linux" },
          ]) {
            const read = expectCode(
              await send(allowCtx, "manage_issues", { action: "list", limit: 1, ...target }),
              "REPO_NOT_ALLOWED"
            );
            j.expect(
              /allow/i.test(read.message) &&
                read.message.includes(`${target.owner}/${target.repo}`),
              `the refusal names the repository and the allow-list: ${read.message}`
            );
          }
          // A repository that does not exist is "not allowed", never "not found": GitHub was not asked.
          const write = expectCode(
            await send(allowCtx, "manage_issues", {
              action: "create",
              title: `Must not exist [${ctx.runId}]`,
              description: "refused before any request",
              owner: ctx.owner,
              repo: ghostRepo,
            }),
            "REPO_NOT_ALLOWED"
          );
          j.expect(write.message.length > 0, "the refusal explains itself");
          const audited = await pollUntil(
            "the refused create reaches the audit log",
            async () =>
              listPage(
                (
                  await allowCtx.client.call("system", {
                    action: "audit_query",
                    tool: "manage_issues",
                    toolAction: "create",
                    outcome: "error",
                    limit: 20,
                  })
                ).data,
                "audit"
              ).items,
            (items) =>
              items.some((r) => /REPO_NOT_ALLOWED|not allowed/i.test(String(r.error ?? ""))),
            { timeoutMs: 15_000, everyMs: 1_000 }
          );
          j.expect(
            audited.every(
              (r) => !String(r.target ?? "").includes(ghostRepo) || r.outcome === "error"
            ),
            "nothing about the refused repository was recorded as a success"
          );
          // The control: a server without the allow-list refuses the second repository too.
          expectCode(
            await send(ctx, "manage_issues", {
              action: "list",
              limit: 1,
              owner: ctx.owner,
              repo: repo2,
            }),
            "REPO_NOT_ALLOWED"
          );
        }
      );

      // ---- registries are per repository ---------------------------------------------------
      await j.step(
        "registry and claims are independent per repository: neither registry sees the other's agents",
        async () => {
          const first = await registerAgent(ctx, JOURNEY, "repo1", "engineer");
          repo1Agents.push(first.agentId);
          const other = dataOf(
            await act(secondCtx, "agent_work", {
              action: "register",
              name: `${JOURNEY}-repo2-${ctx.runId}`,
              role: "engineer",
              runtime: "claude-code",
              capabilities: [],
            }),
            "register in repo 2"
          );
          const otherId = str(other.id, "repo 2 agent id");
          repo2Agents.push(otherId);

          j.expect((await agentRecord(ctx, first.agentId)) !== undefined, "repo 1 knows its agent");
          j.expect(
            (await agentRecord(ctx, otherId)) === undefined,
            "repo 1's registry must not hold repo 2's agent"
          );
          j.expect((await agentRecord(secondCtx, otherId)) !== undefined, "repo 2 knows its agent");
          j.expect(
            (await agentRecord(secondCtx, first.agentId)) === undefined,
            "repo 2's registry must not hold repo 1's agent"
          );

          for (const [args, what] of [
            [{ action: "get_my_state", agentId: first.agentId }, "get_my_state"],
            [
              { action: "checkout_task", agentId: first.agentId, strategy: "oldest_first" },
              "checkout_task",
            ],
          ] as const) {
            const refused = outcome(await send(secondCtx, "agent_work", args));
            j.expect(
              !refused.ok && /NOT_FOUND/i.test(refused.code ?? ""),
              `repo 2 must not know repo 1's agent for ${what}: ${refused.code} ${refused.message.slice(0, 160)}`
            );
          }
        }
      );

      // ---- webhooks -------------------------------------------------------------------------
      await j.step(
        "webhooks: a delivery for the allow-listed repository is accepted, one for a third repository is skipped",
        async () => {
          const events = async (): Promise<Json[]> => {
            const res = await fetch(`${base}/events/recent?limit=100`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (res.status !== 200) throw new Error(`GET /events/recent -> ${res.status}`);
            return arr(rec(await res.json(), "events/recent").events, "events").map((e, i) =>
              rec(e, `events[${i}]`)
            );
          };
          const deliver = async (repository: string, number: number) => {
            const payload = {
              action: "opened",
              issue: {
                id: 7_100_000_000 + number,
                number,
                title: `Seed webhook issue [${ctx.runId}]`,
                state: "open",
                html_url: `https://github.com/${repository}/issues/${number}`,
                user: { login: "seed" },
                labels: [],
              },
              repository: { full_name: repository },
              sender: { login: "seed" },
            };
            const body = JSON.stringify(payload);
            const res = await fetch(`${base}/webhooks/github`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-GitHub-Event": "issues",
                "X-GitHub-Delivery": `seed-${ctx.runId}-${randomBytes(4).toString("hex")}`,
                "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`,
              },
              body,
            });
            return { status: res.status, body: rec(await res.json(), "webhook reply") };
          };

          const accepted = await deliver(repo2Full, issueNumber);
          j.equal(accepted.status, 200, "the second repository's delivery is accepted");
          j.expect(accepted.body.skipped !== true, "it is not skipped");
          j.equal(accepted.body.eventsGenerated, 1, "one event is generated");
          const subject = `${repo2Full}#${issueNumber}`;
          j.expect(
            (await events()).some((e) => e.subject === subject),
            `GET /events/recent holds an event about ${subject}`
          );

          const configured = await deliver(repo1Full, 424_242);
          j.expect(
            configured.status === 200 && configured.body.skipped !== true,
            "the configured repository is always accepted"
          );

          const skipped = await deliver(ghostFull, 4242);
          j.equal(skipped.status, 200, "a third repository is acknowledged, not rejected");
          j.equal(skipped.body.skipped, true, "and skipped");
          j.equal(skipped.body.reason, "repository_not_allowed", "with the reason");
          j.expect(
            !(await events()).some((e) => String(e.subject).startsWith(ghostFull)),
            "nothing about the third repository is stored"
          );
        }
      );
    } finally {
      await j.step(
        "teardown: close the issue in the second repository, deregister agents, stop the servers",
        async () => {
          for (const number of repo2Issues) {
            if (allowServer) {
              await send(allowServer, "manage_issues", {
                action: "update",
                issueId: String(number),
                status: "closed",
                owner: ctx.owner,
                repo: repo2,
              }).catch(() => undefined);
            }
          }
          if (secondServer) await teardown(secondServer, [], repo2Agents, []);
          await teardown(ctx, [], repo1Agents, []);
          for (const close of closers.reverse()) await close().catch(() => undefined);
          for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
        }
      );
    }
  },
});
