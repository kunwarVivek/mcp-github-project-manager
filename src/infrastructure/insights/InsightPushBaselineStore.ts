import { z } from "zod";
import type { PushBaselinePort } from "../../services/insights/InsightScheduler";
import { RegistryBranchFile } from "../agent/RegistryBranchFile";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";

/** Path of the push baseline on the `agent-registry` orphan branch. */
export const INSIGHT_PUSH_BASELINE_FILE = "insights/push-baseline.json";

const BaselineDocumentSchema = z.object({
  version: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }),
  /** insight id -> score at which it was last announced. */
  scores: z.record(z.string(), z.number().min(0).max(100)),
});
type BaselineDocument = z.infer<typeof BaselineDocumentSchema>;

export interface InsightPushBaselineStoreOptions {
  /** Creates the registry branch when it is missing, e.g. `() => agentStore.listAgents()`. */
  ensureBranch: () => Promise<unknown>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The insight push scheduler's baseline as `insights/push-baseline.json` on the
 * registry branch (sha compare-and-swap), so "what was already announced" survives a
 * restart and is shared by replicas instead of living in one process's memory.
 */
export class InsightPushBaselineStore implements PushBaselinePort {
  private readonly file: RegistryBranchFile<BaselineDocument>;
  private readonly now: () => Date;

  constructor(factory: GitHubRepositoryFactory, options: InsightPushBaselineStoreOptions) {
    this.now = options.now ?? (() => new Date());
    this.file = new RegistryBranchFile<BaselineDocument>(factory, {
      path: INSIGHT_PUSH_BASELINE_FILE,
      empty: () => ({ version: 1, updatedAt: this.now().toISOString(), scores: {} }),
      parse: (value) => BaselineDocumentSchema.parse(value),
      message: "Update insight push baseline",
      ensureBranch: options.ensureBranch,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
  }

  async load(): Promise<Record<string, number>> {
    return (await this.file.read()).scores;
  }

  /** Replaces the stored scores with `scores` (the scheduler is the single writer of this file). */
  async save(scores: Record<string, number>): Promise<void> {
    await this.file.update(() => ({
      version: 1,
      updatedAt: this.now().toISOString(),
      scores,
    }));
  }
}
