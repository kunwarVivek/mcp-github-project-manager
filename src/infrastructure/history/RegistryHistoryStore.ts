import { z } from "zod";
import {
  type DailyDigest,
  DailyDigestSchema,
  DaySchema,
  dayFromIndex,
  dayIndex,
} from "../../domain/history/digest";
import { RegistryBranchFile } from "../agent/RegistryBranchFile";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";

/** Directory of the history on the `agent-registry` orphan branch. */
export const HISTORY_DIR = "history";

export interface RegistryHistoryStoreOptions {
  /** Creates the registry branch when it is missing, e.g. `() => agentStore.listAgents()`. */
  ensureBranch: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Filesystem-safe, injective form of a project node id: `[A-Za-z0-9_-]` stay, every other
 * character becomes `~` + its hex code point (so two ids never share a directory).
 */
export function projectKey(projectId: string): string {
  if (projectId.length === 0) throw new Error("projectId must not be empty");
  return [...projectId]
    .map((ch) => (/[A-Za-z0-9_-]/.test(ch) ? ch : `~${ch.codePointAt(0)?.toString(16)}`))
    .join("");
}

/** `history/<projectKey>/<YYYY-MM>.jsonl` */
export function historyFilePath(projectId: string, day: string): string {
  return `${HISTORY_DIR}/${projectKey(projectId)}/${DaySchema.parse(day).slice(0, 7)}.jsonl`;
}

const MonthSchema = z.array(DailyDigestSchema);

/** One JSON object per line, ascending by day. */
const jsonlCodec = {
  decode: (text: string): unknown =>
    text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line)),
  encode: (digests: DailyDigest[]): string =>
    digests.length === 0 ? "" : `${digests.map((d) => JSON.stringify(d)).join("\n")}\n`,
};

/**
 * The append-only project history: one digest per project per day, one JSONL file per month
 * on the registry branch, written through {@link RegistryBranchFile}'s sha compare-and-swap
 * (same retry policy, read-your-writes guard and atomicity per file). An upsert replaces only
 * the line of its own day; every other line is carried over byte for byte.
 */
export class RegistryHistoryStore {
  constructor(
    private readonly factory: GitHubRepositoryFactory,
    private readonly options: RegistryHistoryStoreOptions
  ) {}

  private file(projectId: string, day: string): RegistryBranchFile<DailyDigest[]> {
    return new RegistryBranchFile<DailyDigest[]>(this.factory, {
      path: historyFilePath(projectId, day),
      empty: () => [],
      parse: (value) => MonthSchema.parse(value),
      codec: jsonlCodec,
      message: `Record project history ${day.slice(0, 7)}`,
      ensureBranch: this.options.ensureBranch,
      ...(this.options.sleep === undefined ? {} : { sleep: this.options.sleep }),
    });
  }

  /** Insert the digest's day, or replace that day's line; a digest equal to the stored one writes nothing. */
  async upsertDay(digest: DailyDigest): Promise<void> {
    const checked = DailyDigestSchema.parse(digest);
    await this.file(checked.projectId, checked.day).update((current) =>
      [...current.filter((d) => d.day !== checked.day), checked].sort((a, b) =>
        a.day.localeCompare(b.day)
      )
    );
  }

  /** Digests of `projectId` with `fromDay <= day <= toDay` (both inclusive), ascending. */
  async readRange(projectId: string, fromDay: string, toDay: string): Promise<DailyDigest[]> {
    const from = DaySchema.parse(fromDay);
    const to = DaySchema.parse(toDay);
    const months: string[] = [];
    for (let i = dayIndex(from); i <= dayIndex(to); ) {
      const day = dayFromIndex(i);
      months.push(day.slice(0, 7));
      // jump to the first day of the next month
      const [y, m] = day.split("-").map(Number) as [number, number];
      i = dayIndex(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`);
    }
    const out: DailyDigest[] = [];
    for (const month of months) {
      const digests = await this.file(projectId, `${month}-01`).read();
      out.push(...digests.filter((d) => d.projectId === projectId && d.day >= from && d.day <= to));
    }
    return out;
  }
}
