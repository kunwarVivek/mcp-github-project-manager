import { aiModeInUse } from "../runtime/ai-mode";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import { addToProject, arr, createIssue, ensureLabel, rec, str } from "./support";
import { aiRead, expectModelAnswered, isFakeMode, metaOf } from "./support-ai";

const JOURNEY = "pm-planning-ai";

const TEAM = [{ name: "Asha" }, { name: "Ben", availabilityPercent: 50 }];
const VELOCITY = 20;

interface Item {
  id: string;
  title: string;
  points: number;
  priority: "critical" | "high" | "medium" | "low";
  dependencies?: string[];
}

const BACKLOG: Item[] = [
  { id: "a", title: "Refund status emails", points: 5, priority: "high" },
  { id: "b", title: "Fraud checks on refunds", points: 5, priority: "high", dependencies: ["a"] },
  { id: "c", title: "Dark mode for the dashboard", points: 3, priority: "low" },
  { id: "d", title: "Ledger export for finance", points: 8, priority: "medium" },
  { id: "e", title: "Support macros for refunds", points: 8, priority: "low" },
];
const GOALS = ["Reduce fraud losses"];

const withItems = (items: Item[]): Json[] =>
  items.map((i) => ({ ...i, description: `${i.title} for the card refunds project` }));

/**
 * PM plans a sprint with the AI: capacity from the team, a ranked backlog that honours the goals, a sprint that
 * fits the capacity and its dependencies, and the next task that fits the hours that are left.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "project"],
  tiers: ["full"],
  estimatePoints: 80,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const ai = aiModeInUse() !== "off";
    const exact = isFakeMode();
    const projectId = need(ctx.shared, "project.id");
    let load = 0;

    if (ai) {
      await j.step(
        "Decision: capacity follows velocity and availability, and its buffer is explained",
        async () => {
          const capacity = await aiRead(ctx, "ai_plan", {
            action: "calculate_capacity",
            velocity: VELOCITY,
            teamMembers: TEAM,
          });
          load = Number(capacity.recommendedLoad);
          const total = Number(capacity.totalPoints);
          j.expect(
            load > 0 && load <= total,
            `the recommended load (${load}) is within the total (${total})`
          );
          j.expect(
            total <= VELOCITY,
            `a half-available member cannot raise capacity above the velocity: ${total} > ${VELOCITY}`
          );
          const buffer = rec(capacity.buffer, "buffer");
          j.expect(str(buffer.reasoning, "buffer reasoning").length > 0, "the buffer is explained");
          j.expect(
            !metaOf(capacity, "calculate_capacity").degraded,
            "capacity is computed, not guessed"
          );
        },
        { critical: true }
      );

      await j.step(
        "Decision: the ranked backlog follows priority and the business goals",
        async () => {
          const result = await aiRead(ctx, "ai_plan", {
            action: "prioritize_backlog",
            backlogItems: withItems(BACKLOG),
            sprintCapacity: load,
            businessGoals: GOALS,
          });
          expectModelAnswered(j, result, "prioritize_backlog");
          const ranked = arr(result.prioritizedItems, "prioritizedItems").map((p, n) =>
            rec(p, `ranked ${n}`)
          );
          const ids = ranked.map((r) => String(r.itemId));
          j.equal(
            [...ids].sort(),
            BACKLOG.map((i) => i.id).sort(),
            "every item is ranked once, none invented"
          );
          const scores = ranked.map((r) => Number(r.score));
          j.expect(
            scores.every((s, n) => s >= 0 && s <= 100 && (n === 0 || (scores[n - 1] ?? 0) >= s)),
            `scores are 0-100 and the list is in score order: ${scores.join(", ")}`
          );
          if (exact) {
            const at = (id: string) => ids.indexOf(id);
            j.expect(
              at("b") < at("a"),
              `the item that serves the goal outranks an equal one: ${ids.join(" > ")}`
            );
            j.expect(at("a") < at("c"), `high priority outranks low: ${ids.join(" > ")}`);
          }
        }
      );

      await j.step(
        "Decision: the suggested sprint fits the capacity and keeps dependencies whole",
        async () => {
          const result = await aiRead(ctx, "ai_plan", {
            action: "suggest_composition",
            backlogItems: withItems(BACKLOG),
            velocity: VELOCITY,
            teamMembers: TEAM,
            businessGoals: GOALS,
          });
          expectModelAnswered(j, result, "suggest_composition");
          const picked = arr(result.suggestedItems, "suggestedItems").map((p, n) =>
            rec(p, `picked ${n}`)
          );
          const ids = picked.map((p) => String(p.itemId));
          const known = new Map(BACKLOG.map((i) => [i.id, i]));
          for (const id of ids) j.expect(known.has(id), `suggested item "${id}" is in the backlog`);
          j.equal(new Set(ids).size, ids.length, "no item is suggested twice");
          const points = ids.reduce((sum, id) => sum + (known.get(id)?.points ?? 0), 0);
          j.equal(Number(result.totalPoints), points, "the total is the sum of the items' points");
          j.expect(
            points <= load,
            `the sprint (${points} pts) fits the recommended load (${load} pts)`
          );
          j.expect(
            Math.abs(Number(result.capacityUtilization) - points / load) < 0.02,
            "the utilisation is points over the recommended load"
          );
          for (const [n, id] of ids.entries()) {
            for (const dep of known.get(id)?.dependencies ?? []) {
              const at = ids.indexOf(dep);
              j.expect(
                at >= 0 && at < n,
                `"${id}" is only in the sprint with its dependency "${dep}" before it`
              );
            }
          }
          j.expect(ids.length < BACKLOG.length, "not everything fits, so something was left out");
        }
      );
    } else {
      j.skip("AI sprint planning needs a model", "ai-off");
    }

    await j.step(
      "Decision: the next task is packed against the hours that are left, and unestimated work never fits",
      async () => {
        const feature = `feature:ai-${ctx.runId}`;
        await ensureLabel(ctx, feature, "Seed: AI planning feature");
        const sizes = [
          { key: "two", label: "hours:2", title: "Two hour task" },
          { key: "three", label: "hours:3", title: "Three hour task" },
          { key: "eight", label: "hours:8", title: "Eight hour task" },
          { key: "none", label: undefined, title: "Unestimated task" },
        ];
        for (const s of sizes) {
          if (s.label) await ensureLabel(ctx, s.label, "Seed: estimate in hours");
        }
        const created = [];
        for (const s of sizes) {
          created.push(
            await createIssue(ctx, JOURNEY, s.key, s.title, "A task of the AI planning journey.", [
              feature,
              ...(s.label ? [s.label] : []),
            ])
          );
        }
        await addToProject(ctx, JOURNEY, created);

        const capacity = 6;
        const { data } = await ctx.client.call("ai_generate", {
          action: "get_next_task",
          projectId,
          featureId: `ai-${ctx.runId}`,
          capacity,
          limit: 10,
        });
        const answer = rec(data, "get_next_task");
        const items = arr(answer.items, "items").map((i, n) => rec(i, `item ${n}`));
        const fits = new Map<string, boolean>();
        for (const item of items) {
          const title = str(item.title, "title");
          const key = sizes.find((s) => title.includes(s.title))?.key;
          if (key) fits.set(key, item.sprintFit === true);
        }
        j.equal(fits.size, 4, `all four tasks are candidates, got ${[...fits.keys()].join(", ")}`);
        j.equal(fits.get("two"), true, "the 2h task fits in 6h");
        j.equal(fits.get("three"), true, "the 3h task fits in what is left");
        j.equal(fits.get("eight"), false, "the 8h task is bigger than the capacity");
        j.equal(fits.get("none"), false, "a task without an estimate never fits");
        const packing = rec(answer.capacity, "capacity");
        j.equal(packing.hours, capacity, "the packing reports the capacity asked for");
        j.equal(packing.packedHours, 5, "2h + 3h are packed");
        j.equal(packing.remainingHours, 1, "one hour is left");

        const open = rec(
          (
            await ctx.client.call("ai_generate", {
              action: "get_next_task",
              projectId,
              featureId: `ai-${ctx.runId}`,
              limit: 10,
            })
          ).data,
          "get_next_task without capacity"
        );
        j.expect(
          arr(open.items, "items").every((i) => rec(i, "item").sprintFit === undefined),
          "without a capacity no task is judged against it"
        );
      }
    );
  },
});
