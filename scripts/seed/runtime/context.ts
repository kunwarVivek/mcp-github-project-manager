import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RateBudget } from "./budget";
import type { SeedClient } from "./client";

export type Tier = "smoke" | "full";

export const TIERS: readonly Tier[] = ["smoke", "full"];

export function isTier(value: string): value is Tier {
  return value === "smoke" || value === "full";
}

export interface CleanupSpec {
  tool: string;
  args: Record<string, unknown>;
}

/** An entity only the GitHub REST API can remove (a git ref the product has no action for). */
export interface RestCleanupSpec {
  method: "DELETE";
  path: string;
  /** JSON body the endpoint needs (e.g. `DELETE /contents/{path}` takes the file's `sha` and a message). */
  body?: Record<string, unknown>;
}

/** What a team policy field holds: a limit, a gate, or `null` (no override stored; the default applies). */
export type PolicyValue = number | boolean | null;

/** What the seed did to one team policy field (see runtime/policy.ts). */
export interface PolicyFieldRestore {
  /**
   * Every value the seed wrote to the field. Recorded BEFORE each write: a kill can land between
   * the record and the call, and a write whose answer was lost may or may not have landed.
   */
  set: PolicyValue[];
  /** The value the field held before the seed's first write. */
  prior: PolicyValue;
}

export interface ManifestEntity {
  domain: string;
  kind: string;
  id: string;
  number?: number;
  nodeId?: string;
  url?: string;
  cleanup?: CleanupSpec;
  restCleanup?: RestCleanupSpec;
  /**
   * Team policy fields the seed turns, by their `update_policy` path (`workLoop.requireReview`,
   * `stale.perRole.engineer`, `insights.thresholds.stalledItemDays`). The way out of a `team-policy`
   * entity: cleanup puts `prior` back only in a field that still holds a value the seed set, so a
   * change made since by anyone else is never overwritten.
   */
  policyRestore?: Record<string, PolicyFieldRestore>;
  /**
   * Removed together with its parent entity, so it needs no spec of its own:
   * `project` = dies when the run's project is deleted (items, status updates).
   * Cleanup marks it done once every `project` entity is cleaned.
   */
  cascade?: "project";
  /** Completes the write-ahead intent with the same domain, kind and tag. */
  tag?: string;
  createdAt?: string;
  /** Set by `cleanup` once the entity is gone (or was already gone); a team-policy guard: once it is put back. */
  cleanedAt?: string;
  /** Set by `cleanup` when the cleanup call failed for a real reason. */
  cleanupError?: string;
}

/**
 * Written before a create call, removed by the `record` that carries the same
 * tag. One that is still here after a crash is an entity that may exist with no
 * id on file: `sweep` finds it by its run tag.
 */
export interface ManifestIntent {
  domain: string;
  kind: string;
  tag: string;
  at: string;
}

interface ManifestFile {
  runId: string;
  tier: Tier;
  owner: string;
  repo: string;
  startedAt: string;
  entities: ManifestEntity[];
  intents?: ManifestIntent[];
  shared: Record<string, unknown>;
}

/** Entity kinds the product deletes with their project and that have no delete action of their own. */
const CASCADE_KINDS: Record<string, true> = { "project-item": true, "status-update": true };

/** ctx.shared: a Map whose every write is persisted so `journey` can run later. */
export class SharedState extends Map<string, unknown> {
  private readonly onChange: () => void;

  constructor(onChange: () => void, initial?: Record<string, unknown>) {
    super();
    this.onChange = onChange;
    // Seed through the base set: the Map constructor would call the persisting override.
    for (const [key, value] of Object.entries(initial ?? {})) super.set(key, value);
  }

  override set(key: string, value: unknown): this {
    super.set(key, value);
    this.onChange();
    return this;
  }

  override delete(key: string): boolean {
    const had = super.delete(key);
    this.onChange();
    return had;
  }
}

/** Entities created by a run, persisted to manifest.json after every change. */
export class Manifest {
  readonly runId: string;
  readonly tier: Tier;
  readonly owner: string;
  readonly repo: string;
  readonly startedAt: string;
  readonly entities: ManifestEntity[];
  readonly intents: ManifestIntent[];
  readonly shared: SharedState;
  private readonly path: string;

  private constructor(path: string, file: ManifestFile) {
    this.path = path;
    this.runId = file.runId;
    this.tier = file.tier;
    this.owner = file.owner;
    this.repo = file.repo;
    this.startedAt = file.startedAt;
    this.entities = file.entities;
    this.intents = file.intents ?? [];
    this.shared = new SharedState(() => this.save(), file.shared);
  }

  static create(
    artifactsDir: string,
    init: { runId: string; tier: Tier; owner: string; repo: string }
  ): Manifest {
    mkdirSync(artifactsDir, { recursive: true });
    const manifest = new Manifest(join(artifactsDir, "manifest.json"), {
      ...init,
      startedAt: new Date().toISOString(),
      entities: [],
      shared: {},
    });
    manifest.save();
    return manifest;
  }

  static load(artifactsDir: string): Manifest {
    const path = join(artifactsDir, "manifest.json");
    if (!existsSync(path)) throw new Error(`no manifest at ${path}`);
    const file = JSON.parse(readFileSync(path, "utf8")) as ManifestFile;
    return new Manifest(path, file);
  }

  /**
   * Write-ahead: call BEFORE the create call, with the tag the entity will carry
   * (its title or label). The matching `record({ ..., tag })` completes it.
   */
  intend(intent: { domain: string; kind: string; tag: string }): void {
    this.intents.push({ ...intent, at: new Date().toISOString() });
    this.save();
  }

  /** The create call failed and nothing was made: drop its intent. */
  abandon(intent: { domain: string; kind: string; tag: string }): void {
    this.dropIntent(intent.domain, intent.kind, intent.tag);
    this.save();
  }

  record(entity: ManifestEntity): ManifestEntity {
    const full: ManifestEntity = {
      ...entity,
      createdAt: entity.createdAt ?? new Date().toISOString(),
    };
    if (!full.cleanup && !full.restCleanup && !full.cascade) {
      if (full.kind === "label") {
        // manage_labels has no delete action: the repository's REST API removes it.
        full.restCleanup = {
          method: "DELETE",
          path: `/repos/${this.owner}/${this.repo}/labels/${encodeURIComponent(full.id)}`,
        };
      } else if (CASCADE_KINDS[full.kind]) {
        full.cascade = "project";
      }
    }
    if (full.tag !== undefined) this.dropIntent(full.domain, full.kind, full.tag);
    this.entities.push(full);
    this.save();
    return full;
  }

  private dropIntent(domain: string, kind: string, tag: string): void {
    const at = this.intents.findIndex(
      (i) => i.domain === domain && i.kind === kind && i.tag === tag
    );
    if (at >= 0) this.intents.splice(at, 1);
  }

  save(): void {
    const file: ManifestFile = {
      runId: this.runId,
      tier: this.tier,
      owner: this.owner,
      repo: this.repo,
      startedAt: this.startedAt,
      entities: this.entities,
      intents: this.intents,
      shared: Object.fromEntries(this.shared),
    };
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
    renameSync(tmp, this.path);
  }
}

export interface SeedContext {
  runId: string;
  tier: Tier;
  owner: string;
  repo: string;
  client: SeedClient;
  manifest: Manifest;
  /** Logs to stderr, prefixed with the domain/journey name. */
  log: (message: string) => void;
  artifactsDir: string;
  budget: RateBudget;
  shared: Map<string, unknown>;
}

/** Run id: UTC timestamp to the second, filesystem- and label-safe. */
export function newRunId(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
}

export function runLabel(runId: string): string {
  return `seed:${runId}`;
}

export function logTo(prefix: string): (message: string) => void {
  return (message) => process.stderr.write(`[${prefix}] ${message}\n`);
}
