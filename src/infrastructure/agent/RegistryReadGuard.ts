import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";

/** How long a write is remembered; GitHub's read lag after a commit is seconds at worst. */
const PIN_TTL_MS = 60_000;
/** Bounded memory: files on the registry branch are a handful (registry, claims, policy, ...). */
const MAX_PINS = 64;

/** Stands for "the file did not exist" in a stale-sha set. */
const MISSING = "";

interface Pin {
  /** Blob shas (or {@link MISSING}) that this process overwrote; a read returning one is stale. */
  stale: Set<string>;
  sha: string;
  text: string;
  expiresAt: number;
}

export interface PinnedFile {
  sha: string;
  text: string;
}

/**
 * Read-your-writes for files on the `agent-registry` branch.
 *
 * A Contents API read by branch ref can lag a commit made a moment ago and
 * return the version this process just overwrote. After a write `P: S0 -> S1`
 * the guard remembers `S1` and its content; a later read of `P` that returns
 * `S0` is stale, so {@link resolve} hands back the written version instead. A
 * read returning any other sha (another writer, or GitHub caught up) wins and
 * drops the pin; so does the TTL. Compare-and-swap writes are untouched: a
 * stale base still gets 409 and the retry re-reads through this guard.
 */
export class RegistryReadGuard {
  private readonly pins = new Map<string, Pin>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Record a committed write.
   * @param previousSha blob sha presented to the write; undefined when the file was created.
   * @param written sha of the new blob (from the write response) and the UTF-8 text committed.
   */
  recordWrite(path: string, previousSha: string | undefined, written: PinnedFile): void {
    const current = this.live(path);
    const stale = new Set(current?.stale);
    stale.add(previousSha ?? MISSING);
    stale.delete(written.sha);
    this.pins.delete(path);
    this.pins.set(path, {
      stale,
      sha: written.sha,
      text: written.text,
      expiresAt: this.now() + PIN_TTL_MS,
    });
    while (this.pins.size > MAX_PINS) {
      const oldest = this.pins.keys().next().value;
      if (oldest === undefined) break;
      this.pins.delete(oldest);
    }
  }

  /**
   * The version to use instead of a read, or undefined when the read is fine.
   * @param readSha blob sha the read returned; undefined when the read found no file.
   */
  resolve(path: string, readSha: string | undefined): PinnedFile | undefined {
    const pin = this.live(path);
    if (!pin) return undefined;
    if (pin.stale.has(readSha ?? MISSING)) return { sha: pin.sha, text: pin.text };
    this.pins.delete(path);
    return undefined;
  }

  private live(path: string): Pin | undefined {
    const pin = this.pins.get(path);
    if (!pin) return undefined;
    if (pin.expiresAt <= this.now()) {
      this.pins.delete(path);
      return undefined;
    }
    return pin;
  }
}

const guards = new WeakMap<GitHubRepositoryFactory, RegistryReadGuard>();

/** The one guard of a process's GitHub connection, shared by every registry-branch store. */
export function registryReadGuard(factory: GitHubRepositoryFactory): RegistryReadGuard {
  let guard = guards.get(factory);
  if (!guard) {
    guard = new RegistryReadGuard();
    guards.set(factory, guard);
  }
  return guard;
}

/** Blob sha of a Contents API write response, when it carries one. */
export function writtenSha(response: unknown): string | undefined {
  const sha = (response as { data?: { content?: { sha?: unknown } | null } } | undefined)?.data
    ?.content?.sha;
  return typeof sha === "string" ? sha : undefined;
}
