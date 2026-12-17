import { CLEANUP_SCOPE, type SeedClient, SeedToolError } from "./client";
import { logTo, type Manifest, type ManifestEntity } from "./context";
import { runRestCleanup } from "./github";
import { restorePolicyFields } from "./policy";
import type { CleanupSummary } from "./report";
import { endHeldClaim, isAlreadyGone } from "./sweep";

const log = logTo("seed");

/**
 * Replays every entity's cleanup, newest first. Entities that die with their
 * project (`cascade`) are settled once every project entity is cleaned. A dead
 * server (a journey killed it) is restarted once. Its calls run under `CLEANUP_SCOPE`, the one
 * scope a closing client still sends (see `SeedClient.startClosing`).
 */
export async function replayCleanup(
  client: SeedClient,
  manifest: Manifest
): Promise<CleanupSummary> {
  const result: CleanupSummary = {
    at: new Date().toISOString(),
    attempted: 0,
    cleaned: 0,
    alreadyGone: 0,
    failed: [],
    skippedNoSpec: 0,
    cascaded: 0,
    cascadeLeft: 0,
    unresolvedIntents: manifest.intents.length,
  };
  const scoped = client.scoped(CLEANUP_SCOPE);
  let restarted = false;

  const clean = async (entity: ManifestEntity): Promise<void> => {
    if (entity.restCleanup) {
      const done = await runRestCleanup(entity.restCleanup);
      if (done === "alreadyGone") result.alreadyGone += 1;
      else result.cleaned += 1;
    } else if (entity.cleanup) {
      if (entity.cleanup.tool === "agent_manage" && entity.cleanup.args.action === "deregister") {
        await endHeldClaim(scoped, String(entity.cleanup.args.agentId));
      }
      await scoped.call(entity.cleanup.tool, entity.cleanup.args);
      result.cleaned += 1;
    } else if (entity.policyRestore) {
      const { left } = await restorePolicyFields(scoped, entity.policyRestore);
      if (left.length > 0) {
        log(`${entity.id}: left alone, changed since the seed set it: ${left.join(", ")}`);
      }
      result.cleaned += 1;
    }
  };

  for (const entity of [...manifest.entities].reverse()) {
    if (entity.cleanedAt || entity.cascade) continue;
    if (!entity.cleanup && !entity.restCleanup && !entity.policyRestore) {
      result.skippedNoSpec += 1;
      continue;
    }
    result.attempted += 1;
    try {
      try {
        await clean(entity);
      } catch (error) {
        if (!(error instanceof SeedToolError) || error.code !== "transport" || restarted)
          throw error;
        restarted = true;
        log("server is gone: restarting it to finish the cleanup");
        await client.restart();
        await clean(entity);
      }
      entity.cleanedAt = new Date().toISOString();
      entity.cleanupError = undefined;
    } catch (error) {
      if (error instanceof SeedToolError && isAlreadyGone(error)) {
        result.alreadyGone += 1;
        entity.cleanedAt = new Date().toISOString();
        entity.cleanupError = undefined;
      } else {
        const text = error instanceof Error ? error.message : String(error);
        entity.cleanupError = text;
        result.failed.push({
          domain: entity.domain,
          kind: entity.kind,
          id: entity.id,
          error: text,
        });
        log(`could not clean ${entity.domain}/${entity.kind} ${entity.id}: ${text}`);
      }
    }
    manifest.save();
  }

  // Cascade entities went with their project; they are only settled when it is gone.
  const projects = manifest.entities.filter((e) => e.kind === "project");
  const projectsGone = projects.length > 0 && projects.every((p) => p.cleanedAt);
  for (const entity of manifest.entities) {
    if (!entity.cascade || entity.cleanedAt) continue;
    if (projectsGone) {
      entity.cleanedAt = new Date().toISOString();
      result.cascaded = (result.cascaded ?? 0) + 1;
    } else {
      result.cascadeLeft = (result.cascadeLeft ?? 0) + 1;
    }
  }
  manifest.save();
  return result;
}
