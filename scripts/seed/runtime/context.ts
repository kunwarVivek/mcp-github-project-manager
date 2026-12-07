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
  createdAt?: string;
  /** Set by `cleanup` once the entity is gone (or was already gone). */
  cleanedAt?: string;
  /** Set by `cleanup` when the cleanup call failed for a real reason. */
  cleanupError?: string;
}

interface ManifestFile {
  runId: string;
  tier: Tier;
  owner: string;
  repo: string;
  startedAt: string;
  entities: ManifestEntity[];
  shared: Record<string, unknown>;
}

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

  record(entity: ManifestEntity): void {
    this.entities.push({ ...entity, createdAt: entity.createdAt ?? new Date().toISOString() });
    this.save();
  }

  save(): void {
    const file: ManifestFile = {
      runId: this.runId,
      tier: this.tier,
      owner: this.owner,
      repo: this.repo,
      startedAt: this.startedAt,
      entities: this.entities,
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
