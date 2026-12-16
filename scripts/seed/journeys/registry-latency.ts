import { isRecord } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { gh, githubToken } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  act,
  addToProject,
  bodyWithCriteria,
  createIssue,
  ensureLabel,
  registerAgent,
  teardown,
} from "./support";

const JOURNEY = "registry-latency";
const CYCLES = 5;
const REGISTRY_BRANCH = "agent-registry";
/** The bead's target (gcn): checkout and release each answer in under 4 s at the median. */
const P50_TARGET_MS = 4_000;

const CLAIM_MESSAGE = "Claim issue and update agent";
const RELEASE_MESSAGE = "Release issue and update agent";

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

function summarize(samples: number[]): { p50: number; p95: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) };
}

async function registryHead(ctx: SeedContext, token: string): Promise<string> {
  const ref = await gh(
    token,
    "GET",
    `/repos/${ctx.owner}/${ctx.repo}/git/ref/heads/${REGISTRY_BRANCH}`
  );
  const object = isRecord(ref) ? ref.object : undefined;
  if (!isRecord(object) || typeof object.sha !== "string") {
    throw new Error(`could not resolve the head of ${REGISTRY_BRANCH}`);
  }
  return object.sha;
}

/** Commit messages added to the registry branch after `base` (oldest first). */
async function commitsSince(
  ctx: SeedContext,
  token: string,
  base: string,
  head: string
): Promise<string[]> {
  if (base === head) return [];
  const compared = await gh(
    token,
    "GET",
    `/repos/${ctx.owner}/${ctx.repo}/compare/${base}...${head}?per_page=100`
  );
  const commits = isRecord(compared) && Array.isArray(compared.commits) ? compared.commits : [];
  return commits.map((c) => {
    const commit = isRecord(c) && isRecord(c.commit) ? c.commit : undefined;
    return typeof commit?.message === "string" ? (commit.message.split("\n")[0] ?? "") : "";
  });
}

/**
 * Role: worker, on the hot path of the loop. One agent claims and releases one task
 * {@link CYCLES} times against the real API, timing each call end to end (registry commit,
 * board write and the audit around them):
 *
 *  - p50 of checkout and of release stays under 4 s (the atomic-commit target); p95 is reported,
 *    never failed on (one slow GitHub moment is not a regression)
 *  - every checkout and every release is exactly ONE registry commit (claim + agent record
 *    together); any other commit in the window is a contending writer and is reported
 *
 * The number of compare-and-swap retries is not visible from outside the server process; the
 * commits other writers landed in the window are the contention that causes them, and the
 * wall-clock figures include whatever retries happened.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "worker",
  needsDomains: ["labels-milestones", "project"],
  tiers: ["full"],
  // Latency is only meaningful (and the commit count only exact) when nothing else writes the registry.
  serial: true,
  estimatePoints: 150,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const label = `journey:${JOURNEY}-${ctx.runId}`;
    const agentIds: string[] = [];
    const issueNumbers: number[] = [];
    const held: { agentId: string; taskId: string }[] = [];

    try {
      const world = await j.step(
        "setup: one engineer, one task in its own pool",
        async () => {
          await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
          const agent = await registerAgent(ctx, JOURNEY, "eng", "engineer");
          agentIds.push(agent.agentId);
          const issue = await createIssue(
            ctx,
            JOURNEY,
            "task",
            "Latency probe task",
            bodyWithCriteria("Registry latency fixture."),
            [label]
          );
          issueNumbers.push(issue.number);
          const [item] = await addToProject(ctx, JOURNEY, [issue]);
          if (!item) throw new Error(`#${issue.number} was not added to the project`);
          return { agent, taskId: String(issue.number) };
        },
        { critical: true }
      );
      j.expect(world, "setup failed");
      const { agent, taskId } = world;

      const checkouts: number[] = [];
      const releases: number[] = [];
      const token = await githubToken();
      const headBefore = await registryHead(ctx, token);

      await j.step(`${CYCLES} checkout/release cycles, each call timed`, async () => {
        for (let cycle = 1; cycle <= CYCLES; cycle++) {
          let started = performance.now();
          await act(ctx, "agent_work", {
            action: "checkout_task",
            agentId: agent.agentId,
            projectId,
            labels: [label],
            strategy: "oldest_first",
          });
          checkouts.push(performance.now() - started);
          held.push({ agentId: agent.agentId, taskId });

          started = performance.now();
          await act(ctx, "agent_work", {
            action: "release_task",
            agentId: agent.agentId,
            taskId,
            reason: `journey: latency cycle ${cycle}`,
          });
          releases.push(performance.now() - started);
          held.length = 0;
        }
      });

      await j.step("p50 of checkout and release is under 4 s (p95 is reported only)", () => {
        j.equal(checkouts.length, CYCLES, "every checkout must have completed");
        j.equal(releases.length, CYCLES, "every release must have completed");
        const claim = summarize(checkouts);
        const release = summarize(releases);
        j.metric("checkout p50", Math.round(claim.p50), "ms");
        j.metric("checkout p95", Math.round(claim.p95), "ms");
        j.metric("release p50", Math.round(release.p50), "ms");
        j.metric("release p95", Math.round(release.p95), "ms");
        ctx.log(
          `checkout p50 ${Math.round(claim.p50)} ms / p95 ${Math.round(claim.p95)} ms; release p50 ${Math.round(release.p50)} ms / p95 ${Math.round(release.p95)} ms`
        );
        j.atMost(claim.p50, P50_TARGET_MS, "checkout p50 (ms) must beat the 4 s target");
        j.atMost(release.p50, P50_TARGET_MS, "release p50 (ms) must beat the 4 s target");
      });

      await j.step(
        "each call was ONE registry commit; commits by other writers are reported as contention",
        async () => {
          const messages = await commitsSince(
            ctx,
            token,
            headBefore,
            await registryHead(ctx, token)
          );
          const claims = messages.filter((m) => m === CLAIM_MESSAGE).length;
          const ends = messages.filter((m) => m === RELEASE_MESSAGE).length;
          const others = messages.length - claims - ends;
          j.metric("registry commits per checkout", claims / CYCLES);
          j.metric("registry commits per release", ends / CYCLES);
          j.metric("registry commits by other writers", others, "commits");
          j.equal(claims, CYCLES, "claim + agent record must be one commit per checkout");
          j.equal(ends, CYCLES, "claim removal + agent record must be one commit per release");
        }
      );
    } finally {
      await teardown(ctx, held, agentIds, issueNumbers);
    }
  },
});
