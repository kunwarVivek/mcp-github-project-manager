import { isRecord } from "../runtime/client";
import { defineDomain } from "../runtime/dag";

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

    // Cheap product read proving the scratch repo is reachable with this token.
    const { data: labels } = await ctx.client.call("manage_labels", { action: "list", limit: 1 });
    if (labels === undefined) {
      throw new Error(`manage_labels/list returned no data for ${ctx.owner}/${ctx.repo}`);
    }

    const reading = await ctx.budget.read();
    ctx.shared.set("owner", ctx.owner);
    ctx.shared.set("repo", ctx.repo);
    ctx.shared.set("preflight", {
      authenticated: true,
      // PRODUCT GAP: no action exposes the authenticated viewer (login), so
      // only the repository the token can read is recorded.
      viewer: null,
      restRateLimit: { remaining: rate.remaining, limit: rate.limit },
      budget: reading,
      aiAvailable: ai?.available === true,
      aiModels: ai && isRecord(ai.models) ? ai.models : null,
    });
    ctx.log(
      `auth ok; ${ctx.owner}/${ctx.repo} reachable; ${reading.source} remaining ${reading.remaining}/${reading.limit}; ai=${ai?.available === true}`
    );
  },
});
