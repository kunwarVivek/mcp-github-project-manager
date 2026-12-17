import { dirname } from "node:path";
import { arr, listPage, rec } from "../journeys/support";
import { type AiMode, aiModeInUse } from "../runtime/ai-mode";
import { isRecord } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { replayEarlierGuards, resetSeedPolicyOverrides } from "../runtime/policy";
import { put } from "../state";

/**
 * A run that asks for AI must not quietly cover less: the server has to report a
 * model it can reach (health), and `doctor` (no model call) must have no warning
 * about the AI setup (a CLI that is missing or logged out, an open breaker).
 */
async function verifyAi(ctx: SeedContext, mode: AiMode, available: boolean): Promise<void> {
  const report = rec((await ctx.client.call("system", { action: "doctor" })).data, "doctor");
  const problems = arr(report.findings, "doctor.findings")
    .map((f, i) => rec(f, `doctor.findings[${i}]`))
    .filter((f) => f.area === "ai" && f.severity !== "info")
    .map((f) => `${String(f.id)}: ${String(f.message)}`);
  if (!available) {
    throw new Error(
      `SEED_AI=${mode} but system/health_check reports ai.available=false` +
        `${mode === "fake" ? " (the server must be started with the stub's AI_*_BASE_URL; set SEED_FAKE_LLM_URL for a running server)" : ""}. ` +
        "Run with SEED_AI=off to skip the AI journeys."
    );
  }
  if (problems.length > 0) {
    throw new Error(`SEED_AI=${mode} but doctor reports AI problems: ${problems.join(" | ")}`);
  }
}

export const domain = defineDomain({
  name: "preflight",
  dependsOn: [],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 5, full: 5 },
  async run(ctx) {
    const { data: health } = await ctx.client.call("system", { action: "health_check" });
    const services = isRecord(health) && isRecord(health.services) ? health.services : undefined;
    const github = services && isRecord(services.github) ? services.github : undefined;
    const ai = services && isRecord(services.ai) ? services.ai : undefined;

    if (github?.connected !== true) {
      throw new Error(
        "GitHub auth is not usable: system/health_check reports github.connected=false. " +
          "Set GITHUB_TOKEN to a valid token or run `gh auth login`."
      );
    }
    const rate = isRecord(github.rateLimit) ? github.rateLimit : undefined;
    if (typeof rate?.remaining !== "number" || typeof rate.limit !== "number") {
      throw new Error("system/health_check reported no GitHub rate limit");
    }

    // Cheap product read proving the scratch repo is reachable with this token,
    // and that a list answers with the ListResult envelope.
    const { data: labels } = await ctx.client.call("manage_labels", { action: "list", limit: 1 });
    listPage(labels, `manage_labels/list for ${ctx.owner}/${ctx.repo}`);

    // A killed run leaves the team policy as its journeys turned it, on the registry every later
    // run shares: short test thresholds every journey would judge against, work-loop gates that
    // refuse every completion. First put back, field by field, what the guards in earlier runs'
    // manifests recorded (a gate is no sentinel); then reset the sentinel values nothing explains.
    const replayed = await replayEarlierGuards(ctx.client, dirname(ctx.artifactsDir), ctx);
    for (const line of replayed) ctx.log(`put back the team policy an earlier run left: ${line}`);
    const reset = await resetSeedPolicyOverrides(ctx.client);
    if (reset.length > 0) {
      ctx.log(`reset seed-made team policy overrides left by a killed run: ${reset.join(", ")}`);
    }

    const reading = await ctx.budget.read();
    const aiAvailable = ai?.available === true;
    const aiMode = aiModeInUse();
    if (aiMode === "off") {
      if (aiAvailable) {
        ctx.log(
          "SEED_AI=off, but the server has an AI provider of its own: AI journeys still skip"
        );
      }
    } else {
      await verifyAi(ctx, aiMode, aiAvailable);
    }
    put(ctx.shared, "preflight.owner", ctx.owner);
    put(ctx.shared, "preflight.repo", ctx.repo);
    put(ctx.shared, "preflight.aiAvailable", aiAvailable);
    put(ctx.shared, "preflight.aiMode", aiMode);
    ctx.log(
      `auth ok; ${ctx.owner}/${ctx.repo} reachable; ${reading.source} remaining ${reading.remaining}/${reading.limit}; ai=${aiAvailable} mode=${aiMode}`
    );
  },
});
