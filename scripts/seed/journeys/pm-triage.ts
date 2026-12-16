import { INVENTED_ISSUE, INVENTED_LABEL, INVENTED_MILESTONE } from "../fake-llm/kinds";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  addToProject,
  arr,
  checkNextActions,
  dataOf,
  ensureLabel,
  listAll,
  outcome,
  rec,
  str,
} from "./support";
import {
  aiAct,
  aiRead,
  createTextIssue,
  expectModelAnswered,
  isFakeMode,
  issueLabels,
  metaOf,
  repoLabelNames,
  skipWithoutAi,
} from "./support-ai";

const JOURNEY = "pm-triage";

const BUG = {
  title: "Refund API returns 500 when the same request is retried",
  body:
    "Calling POST /refunds twice with the same idempotency key fails with a server error. " +
    "The log shows a NullPointerException in RefundService.process after the first refund settled.",
};
const FEATURE = {
  title: "Add CSV export of refund history for finance operators",
  body:
    "Finance operators would like to download the refund history of a month as a CSV file " +
    "so they can reconcile it in a spreadsheet.",
};
/** A restatement of the bug, as a second reporter would write it: not an issue yet. */
const DUPLICATE_OF_BUG = {
  title: "Refund endpoint returns a 500 when a request is retried",
  body:
    "Calling POST /refunds a second time with the same idempotency key fails with a server error. " +
    "The log shows a NullPointerException in RefundService.process after the first refund settled.",
};

async function commentsOf(ctx: SeedContext, issueNumber: number): Promise<Json[]> {
  return (await listAll(ctx, "manage_issues", { action: "list_comments", issueNumber, limit: 100 }))
    .items;
}

const names = (items: unknown, what: string): string[] =>
  arr(items, what).map((i, n) => str(rec(i, `${what}[${n}]`).label, `${what}[${n}].label`));

/**
 * PM triages the incoming queue with the AI: every proposal is previewed before it is written, what the
 * model invents (labels, issues, milestones that do not exist) never reaches GitHub, and a repeated bug
 * report is found among the repository's own issues.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project"],
  tiers: ["full"],
  estimatePoints: 100,
  async run(ctx: SeedContext, j: JourneyRunner) {
    if (skipWithoutAi(j, "Triage needs a model")) return;
    const exact = isFakeMode();
    const projectId = need(ctx.shared, "project.id");

    let repoLabels: string[] = [];
    let bug: { number: number; nodeId: string; title: string; itemId: string } | undefined;
    let feature: { number: number; nodeId: string; title: string; itemId: string } | undefined;

    await j.step(
      "Setup: a bug report and a feature request wait in the queue",
      async () => {
        repoLabels = await repoLabelNames(ctx);
        if (!repoLabels.some((l) => /bug/i.test(l))) {
          await ensureLabel(ctx, "bug", "Something is broken");
          repoLabels = await repoLabelNames(ctx);
        }
        const [b, f] = await Promise.all([
          createTextIssue(ctx, JOURNEY, "bug", BUG.title, BUG.body),
          createTextIssue(ctx, JOURNEY, "feature", FEATURE.title, FEATURE.body),
        ]);
        const [bugItem, featureItem] = await addToProject(ctx, JOURNEY, [b, f]);
        bug = bugItem;
        feature = featureItem;
      },
      { critical: true }
    );
    if (!bug || !feature) return;
    const queue = { bug, feature };

    await j.step(
      "Decision: label suggestions come from the repository's own labels, and an invented one is flagged",
      async () => {
        const result = await aiRead(ctx, "ai_analyze", {
          action: "suggest_labels",
          issueTitle: BUG.title,
          issueDescription: BUG.body,
        });
        const meta = expectModelAnswered(j, result, "suggest_labels");
        const tiers = ["high", "medium", "low"].flatMap((tier) =>
          arr(result[tier], tier).map((s, n) => rec(s, `${tier}[${n}]`))
        );
        const real = new Set(repoLabels);
        for (const s of tiers) {
          const label = str(s.label, "suggestion label");
          j.equal(
            s.isExisting === true,
            real.has(label),
            `"${label}" is marked as existing exactly when the repository has it`
          );
        }
        j.expect(
          tiers.some((s) => s.isExisting === true),
          "at least one suggestion is a label the repository has"
        );
        const labelsGround = meta.groundedOn.find((g) => g.source === "labels");
        j.expect(labelsGround !== undefined, "the answer says it was grounded on the label list");
        j.equal(
          labelsGround?.items,
          Math.min(100, repoLabels.length),
          "the model saw the repository's labels (up to the catalogue limit)"
        );
        if (exact) {
          const high = names(result.high, "high");
          j.expect(
            high.some((l) => /bug/i.test(l)),
            `a stack trace and a 500 are a bug, high: ${high.join(", ")}`
          );
          const invented = tiers.find((s) => s.label === INVENTED_LABEL);
          const proposed = Array.isArray(result.newLabelProposals)
            ? result.newLabelProposals.some((p) => rec(p, "proposal").name === INVENTED_LABEL)
            : false;
          j.expect(
            invented?.isExisting === false || proposed,
            "a label the model made up is flagged as not existing, never presented as the repository's"
          );
          // A caller's own catalogue replaces the repository's.
          const custom = await aiRead(ctx, "ai_analyze", {
            action: "suggest_labels",
            issueTitle: BUG.title,
            issueDescription: BUG.body,
            existingLabels: [{ name: "bug" }, { name: "needs-design" }],
          });
          const customTiers = ["high", "medium", "low"].flatMap((tier) =>
            arr(custom[tier], tier).map((s) => rec(s, "suggestion"))
          );
          for (const s of customTiers) {
            j.equal(
              s.isExisting === true,
              s.label === "bug" || s.label === "needs-design",
              `"${String(s.label)}" is judged against the catalogue the caller passed`
            );
          }
        }
      }
    );

    await j.step("Decision: enrichment previews labels and writes only on apply", async () => {
      const args = { action: "enrich_issue", projectId, issueId: String(queue.bug.number) };
      const before = await issueLabels(ctx, queue.bug.number);
      const preview = await aiAct(ctx, "ai_analyze", args);
      const p = dataOf(preview, "enrich preview");
      j.equal(rec(p.changes, "changes").mode, "preview", "enrichment is a preview by default");
      j.equal(
        arr(rec(p.changes, "changes").applied, "applied").length,
        0,
        "a preview applies nothing"
      );
      expectModelAnswered(j, p, "enrich_issue");
      const suggested = arr(p.suggestedLabels, "suggestedLabels").map(String);
      for (const l of suggested) {
        j.expect(repoLabels.includes(l), `suggested label "${l}" exists in the repository`);
      }
      const discarded = rec(p.discarded, "discarded");
      if (exact) {
        j.equal(p.suggestedType, "bug", "a stack trace is a bug");
        j.equal(p.suggestedPriority, "high", "a server error on refunds is high priority");
        j.expect(
          arr(discarded.labels, "discarded labels").includes(INVENTED_LABEL),
          "the invented label was discarded and reported"
        );
        j.expect(
          arr(discarded.relatedIssues, "discarded related").includes(INVENTED_ISSUE),
          "an issue the prompt never listed was discarded as related"
        );
        j.equal(discarded.milestone, INVENTED_MILESTONE, "an unknown milestone was discarded");
        j.expect(!suggested.includes(INVENTED_LABEL), "the invented label is not suggested");
      }
      j.equal(
        await issueLabels(ctx, queue.bug.number),
        before,
        "the preview did not touch the issue"
      );
      j.expect(
        preview.nextActions.some((n) => n.args.apply === true),
        "the preview offers the call that writes it"
      );
      await checkNextActions(ctx, preview.nextActions, "enrich preview", { execute: false });

      const applied = await aiAct(ctx, "ai_analyze", { ...args, apply: true });
      const a = dataOf(applied, "enrich apply");
      const changes = rec(a.changes, "changes");
      j.equal(changes.mode, "applied", "apply writes");
      j.equal(arr(changes.failures, "failures").length, 0, "the label write did not fail");
      const after = await issueLabels(ctx, queue.bug.number);
      for (const l of after) {
        j.expect(
          repoLabels.includes(l) || l.startsWith("seed:"),
          `the issue only carries labels the repository has, found "${l}"`
        );
      }
      for (const l of before) j.expect(after.includes(l), `enrichment kept the label "${l}"`);
      for (const l of arr(a.suggestedLabels, "suggestedLabels").map(String)) {
        j.expect(after.includes(l), `the suggested label "${l}" was written`);
      }
      j.expect(!after.includes(INVENTED_LABEL), "a label that does not exist was not written");
    });

    await j.step(
      "Decision: triage previews its actions and, applied, writes them with an audit comment",
      async () => {
        const args = {
          action: "triage_issue",
          projectId,
          issueId: String(queue.feature.number),
          issueNumber: queue.feature.number,
          issueTitle: FEATURE.title,
          issueDescription: FEATURE.body,
        };
        const before = await issueLabels(ctx, queue.feature.number);
        const commentsBefore = (await commentsOf(ctx, queue.feature.number)).length;

        const preview = dataOf(await aiAct(ctx, "ai_analyze", args), "triage preview");
        j.equal(rec(preview.changes, "changes").mode, "preview", "triage is a preview by default");
        j.equal(
          arr(rec(preview.changes, "changes").applied, "applied").length,
          0,
          "a preview applies nothing"
        );
        expectModelAnswered(j, preview, "triage_issue");
        const classification = rec(preview.classification, "classification");
        j.expect(typeof classification.category === "string", "the issue was classified");
        for (const action of arr(preview.actions, "actions").map((a) => rec(a, "action"))) {
          if (action.type === "add_label" || action.type === "label") {
            j.expect(
              repoLabels.includes(String(action.value)),
              `a label action only names repository labels, found "${String(action.value)}"`
            );
          }
        }
        if (exact) {
          j.equal(classification.category, "feature", "a request for new behaviour is a feature");
          const discarded = arr(preview.discardedActions, "discardedActions").map((d) =>
            rec(d, "discarded")
          );
          j.expect(
            discarded.some((d) => d.value === INVENTED_LABEL && /exist/i.test(String(d.reason))),
            "the label the model invented is reported as discarded because it does not exist"
          );
        }
        j.equal(
          await issueLabels(ctx, queue.feature.number),
          before,
          "the preview did not touch the issue"
        );
        j.equal(
          (await commentsOf(ctx, queue.feature.number)).length,
          commentsBefore,
          "the preview wrote no comment"
        );

        const applied = dataOf(
          await aiAct(ctx, "ai_analyze", { ...args, apply: true }),
          "triage apply"
        );
        j.equal(rec(applied.changes, "changes").mode, "applied", "apply writes");
        const comments = await commentsOf(ctx, queue.feature.number);
        j.equal(comments.length, commentsBefore + 1, "an audit comment was written");
        j.expect(
          comments.some((c) => /auto-triage/i.test(JSON.stringify(c))),
          "the comment is the auto-triage record"
        );
        for (const l of await issueLabels(ctx, queue.feature.number)) {
          j.expect(
            repoLabels.includes(l) || l.startsWith("seed:"),
            `triage wrote only labels the repository has, found "${l}"`
          );
        }
      }
    );

    await j.step(
      "Decision: bulk enrichment reports the item it cannot read and still does the others",
      async () => {
        const before = await issueLabels(ctx, queue.feature.number);
        const res = outcome(
          await ctx.client.invoke(
            "ai_analyze",
            {
              action: "enrich_bulk",
              projectId,
              issueIds: [queue.feature.itemId, "PVTI_seed_no_such_item"],
            },
            { timeoutMs: 240_000 }
          )
        );
        j.expect(
          res.failures.some((f) => f.target.includes("PVTI_seed_no_such_item")),
          `the unreadable item is named among the failures: ${JSON.stringify(res.failures)}`
        );
        const data = rec(res.data, "enrich_bulk data");
        j.equal(data.mode, "preview", "bulk enrichment previews by default");
        j.equal(arr(data.enrichments, "enrichments").length, 1, "the readable item was enriched");
        j.equal(await issueLabels(ctx, queue.feature.number), before, "the preview wrote nothing");
      }
    );

    await j.step(
      "Decision: a repeated report is found among the repository's own issues",
      async () => {
        const result = await aiRead(ctx, "ai_analyze", {
          action: "detect_duplicates",
          issueTitle: DUPLICATE_OF_BUG.title,
          issueDescription: DUPLICATE_OF_BUG.body,
        });
        const meta = metaOf(result, "detect_duplicates");
        const issuesGround = meta.groundedOn.find((g) => g.source === "issues");
        j.expect(
          issuesGround !== undefined && Number(issuesGround.items) >= 2,
          "without candidates the repository's recent issues were searched, and the answer says so"
        );
        const found = (tier: string): Json[] =>
          arr(result[tier], tier).map((c, n) => rec(c, `${tier}[${n}]`));
        const all = [
          ...found("highConfidence"),
          ...found("mediumConfidence"),
          ...found("lowConfidence"),
        ];
        const numbers = all.map((c) => Number(c.issueNumber));
        if (meta.degraded) {
          // No embedding model: a keyword stand-in answered, and says so. It still finds a restatement.
          j.expect(
            (meta.degradedReason ?? "").length > 0,
            "the keyword stand-in names why it stood in"
          );
        } else {
          j.expect(meta.inputTokens > 0, "the embeddings were metered");
        }
        j.expect(
          numbers.includes(queue.bug.number),
          `the restated bug #${queue.bug.number} is found: ${numbers.join(", ")}`
        );
        j.expect(
          !numbers.includes(queue.feature.number),
          "an unrelated feature request is not offered as a duplicate"
        );
        if (exact) {
          j.expect(
            found("highConfidence")
              .concat(found("mediumConfidence"))
              .some((c) => Number(c.issueNumber) === queue.bug.number),
            "a near-verbatim restatement is a medium or high confidence duplicate"
          );
          j.expect(!meta.degraded, "embeddings answered");
        }
      }
    );
  },
});
