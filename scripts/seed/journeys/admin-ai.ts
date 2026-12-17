import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiModeInUse, aiOffEnv } from "../runtime/ai-mode";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { tagged } from "../runtime/util";
import { act, arr, dataOf, entity, expectCode, rec, registerAgent, send, str } from "./support";
import {
  AI_CALL_TIMEOUT_MS,
  aiRead,
  aiWithoutModel,
  expectModelAnswered,
  fakeStats,
  isFakeMode,
  metaOf,
  skipWithoutAi,
} from "./support-ai";

const JOURNEY = "admin-ai";

const ITEMS = (ctx: SeedContext) => [
  {
    id: "m1",
    title: tagged(ctx, "Refund status emails"),
    points: 3,
    priority: "high",
    description: "Email customers when a refund is created and when it settles.",
  },
  {
    id: "m2",
    title: tagged(ctx, "Ledger export"),
    points: 5,
    priority: "medium",
    description: "Export the refund ledger for finance.",
  },
];

/** Used tokens of an agent's budget, as the product reports them. */
async function usedTokens(ctx: SeedContext, agentId: string): Promise<number> {
  // get_budget answers an ActionOutcome: the status is its `data`.
  const budget = dataOf(await act(ctx, "agent_manage", { action: "get_budget", agentId }));
  return Number(budget.usedTokens);
}

/**
 * The operator of an AI-backed fleet asks: is AI planning ready, what does it cost, and does the cost stop at
 * the budget? Spend is metered per call (model and embeddings), charged to the calling agent, and an agent
 * whose budget is spent is refused before the model is asked.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["preflight"],
  tiers: ["full"],
  serial: true,
  estimatePoints: 50,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const exact = isFakeMode();
    const dirs: string[] = [];
    const exhausted: string[] = [];

    try {
      await j.step(
        "Decision: AI planning is ready where a model is configured, and unavailable - with the fix - where none is",
        async () => {
          const dir = mkdtempSync(join(tmpdir(), "seed-ai-off-"));
          dirs.push(dir);
          const bare = await ctx.client.sibling({
            ...aiOffEnv(),
            CACHE_DIRECTORY: join(dir, "cache"),
            AUDIT_LOG_PATH: join(dir, "mutations.jsonl"),
          });
          try {
            const caps = arr(
              (await entity({ ...ctx, client: bare }, "system", { action: "setup_readiness" }))
                .capabilities,
              "capabilities"
            ).map((c, n) => rec(c, `capability ${n}`));
            const none = caps.find((c) => c.capability === "ai_planning");
            j.equal(
              none?.status,
              "unavailable",
              "with no model configured AI planning is unavailable"
            );
            j.expect(
              arr(none?.findingIds, "findingIds").some((id) =>
                ["ai.unavailable", "ai.sampling-unsupported"].includes(String(id))
              ),
              `a doctor finding says why: ${JSON.stringify(none?.findingIds)}`
            );
            j.expect(str(none?.fix, "fix").length > 0, "and the capability says how to fix it");

            // The refusal of an AI call on that server is typed, not a crash.
            const answer = await aiWithoutModel({ ...ctx, client: bare }, "ai_plan", {
              action: "prioritize_backlog",
              backlogItems: ITEMS(ctx),
              sprintCapacity: 8,
            });
            j.expect(
              Boolean(answer.refusedWith) || answer.degradedReason !== undefined,
              "an AI call without a model is refused with a code, or answers flagged degraded"
            );
          } finally {
            await bare.close();
          }

          if (aiModeInUse() !== "off") {
            const caps = arr(
              (await entity(ctx, "system", { action: "setup_readiness" })).capabilities,
              "capabilities"
            ).map((c, n) => rec(c, `capability ${n}`));
            const planning = caps.find((c) => c.capability === "ai_planning");
            j.expect(
              planning?.status !== "unavailable",
              `with a model configured AI planning is not unavailable: ${JSON.stringify(planning)}`
            );
            if (exact)
              j.equal(planning?.status, "ready", "against the fake LLM AI planning is ready");
          }
        }
      );

      if (skipWithoutAi(j, "AI spend is metered and capped")) return;

      const meter = await registerAgent(ctx, JOURNEY, "meter", "engineer", {
        budgetTokens: 500_000,
      });

      await j.step(
        "Decision: a model call is metered and charged to the agent that made it - embeddings included",
        async () => {
          const before = await usedTokens(ctx, meter.agentId);
          const stats = exact ? await fakeStats() : undefined;
          const ranked = await aiRead(ctx, "ai_plan", {
            action: "prioritize_backlog",
            backlogItems: ITEMS(ctx),
            sprintCapacity: 8,
            agentId: meter.agentId,
          });
          const used = expectModelAnswered(j, ranked, "prioritize_backlog");
          const order = arr(ranked.prioritizedItems, "prioritizedItems").map((p) =>
            rec(p, "prioritized item")
          );
          j.equal(
            order.map((p) => String(p.itemId)).sort(),
            ["m1", "m2"],
            "every backlog item is ranked once"
          );
          j.expect(
            order.every((p, n) => n === 0 || Number(order[n - 1].score) >= Number(p.score)),
            `the ranking is ordered by score: ${JSON.stringify(order.map((p) => p.score))}`
          );
          const afterModel = await usedTokens(ctx, meter.agentId);
          j.expect(afterModel > before, "the agent's used tokens went up");
          if (exact && stats) {
            const now = await fakeStats();
            j.equal(
              used.inputTokens,
              now.inputTokens - stats.inputTokens,
              "meta input tokens are what the model billed"
            );
            j.equal(
              used.outputTokens,
              now.outputTokens - stats.outputTokens,
              "meta output tokens are what the model billed"
            );
            j.equal(
              afterModel - before,
              used.inputTokens + used.outputTokens,
              "the agent was charged exactly the metered tokens"
            );
          }

          // Embeddings are spend too: a duplicate check on texts nobody embedded before.
          const embedStats = exact ? await fakeStats() : undefined;
          const unique = tagged(ctx, "Refund notification never sent");
          const duplicates = await aiRead(ctx, "ai_analyze", {
            action: "detect_duplicates",
            issueTitle: unique,
            issueDescription: "The customer is never told that the refund was paid out.",
            existingIssues: [
              {
                id: "x1",
                number: 1,
                title: tagged(ctx, "Customers get no refund notification"),
                body: "No email is sent when the refund is paid out to the customer.",
                state: "open",
              },
            ],
            agentId: meter.agentId,
          });
          const dup = metaOf(duplicates, "detect_duplicates");
          if (!dup.degraded) {
            j.expect(dup.inputTokens > 0, "embedding tokens are counted in the usage");
            const afterEmbed = await usedTokens(ctx, meter.agentId);
            j.expect(afterEmbed > afterModel, "and charged to the agent");
            if (exact && embedStats) {
              const now = await fakeStats();
              j.equal(
                dup.inputTokens,
                now.embeddingTokens - embedStats.embeddingTokens,
                "the usage is what the embedding model billed"
              );
              j.equal(
                afterEmbed - afterModel,
                dup.inputTokens + dup.outputTokens,
                "the agent paid for it"
              );
            }
          } else {
            j.expect(
              (dup.degradedReason ?? "").length > 0,
              "without an embedding model the keyword stand-in says why"
            );
          }
        }
      );

      const capped = await registerAgent(ctx, JOURNEY, "capped", "engineer");
      exhausted.push(capped.agentId);

      await j.step(
        "Decision: when AI spend exhausts an agent's budget its next AI call is refused before the model is asked",
        async () => {
          await ctx.client.call("agent_manage", {
            action: "set_budget",
            agentId: capped.agentId,
            totalTokens: 100,
            hardStop: true,
          });
          const first = await aiRead(ctx, "ai_plan", {
            action: "prioritize_backlog",
            backlogItems: ITEMS(ctx),
            sprintCapacity: 8,
            agentId: capped.agentId,
          });
          expectModelAnswered(j, first, "the call that spends the budget");
          const status = dataOf(
            await act(ctx, "agent_manage", { action: "get_budget", agentId: capped.agentId })
          );
          j.equal(status.isExhausted, true, "the call's own spend exhausted the budget");
          const spent = Number(status.usedTokens);

          const stats = exact ? await fakeStats() : undefined;
          const refusal = expectCode(
            await ctx.client.invoke(
              "ai_plan",
              {
                action: "prioritize_backlog",
                backlogItems: ITEMS(ctx),
                sprintCapacity: 8,
                agentId: capped.agentId,
              },
              { timeoutMs: AI_CALL_TIMEOUT_MS }
            ),
            "BUDGET_EXHAUSTED"
          );
          j.expect(
            /set_budget/.test(refusal.message),
            `the refusal says how to continue: ${refusal.message.slice(0, 200)}`
          );
          j.equal(await usedTokens(ctx, capped.agentId), spent, "a refused call is not charged");
          if (exact && stats) {
            const now = await fakeStats();
            j.equal(now.calls, stats.calls, "the model was never asked");
            j.equal(now.embeddingCalls, stats.embeddingCalls, "nor the embedding model");
          }

          if (exact) {
            await ctx.client.call("agent_manage", {
              action: "set_budget",
              agentId: capped.agentId,
              totalTokens: 1_000_000,
            });
            const resumed = await aiRead(ctx, "ai_plan", {
              action: "prioritize_backlog",
              backlogItems: ITEMS(ctx),
              sprintCapacity: 8,
              agentId: capped.agentId,
            });
            expectModelAnswered(j, resumed, "the call after the budget was raised");
          }
        }
      );

      if (exact) {
        await j.step(
          "Decision: the fake model answered within the schemas the product sent",
          async () => {
            j.equal(
              (await fakeStats()).invalidAnswers,
              0,
              "no answer of the fake LLM failed the product's schema"
            );
          }
        );
      }
    } finally {
      // An exhausted budget refuses deregistration: raise it so cleanup can remove the agent.
      for (const agentId of exhausted) {
        await send(ctx, "agent_manage", {
          action: "set_budget",
          agentId,
          totalTokens: 1_000_000,
        }).catch(() => undefined);
      }
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  },
});
