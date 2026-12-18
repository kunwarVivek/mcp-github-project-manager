import { createHash } from "node:crypto";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";

/** Git's own object id of a blob: what GitHub assigns to `text` committed as a file. */
export function blobSha(text: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex");
}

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

/** The registry branch's head as this process last saw it written. */
export interface BranchHead {
  commitSha: string;
}

/**
 * A branch head together with the files whose exact content at that head is held: the head this
 * process last wrote ({@link RegistryReadGuard.knownHead}), or one just read together with its
 * files (`readRegistryHead`).
 */
export interface KnownHead extends BranchHead {
  /**
   * The file as committed at this head, when it is held: this process wrote it there or on the
   * way to it, or the request that read the head returned all of it.
   */
  file(path: string): PinnedFile | undefined;
}

/**
 * A remembered head older than this is read again. A stale head is harmless (the ref update is a
 * compare-and-swap and loses cleanly), it only costs the attempt that used it.
 */
export const HEAD_TTL_MS = 30_000;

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
  private head: (BranchHead & { expiresAt: number; files: Map<string, PinnedFile> }) | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The branch head left by this process's own last write, or undefined when unknown or old.
   * Lets the next atomic commit skip reading the ref and the commit; it is only a first guess,
   * so a write that finds the branch moved on re-reads the head (see `commitRegistryFiles`).
   */
  knownHead(): KnownHead | undefined {
    const head = this.head;
    if (!head) return undefined;
    if (head.expiresAt <= this.now()) {
      this.head = undefined;
      return undefined;
    }
    const files = head.files;
    return { commitSha: head.commitSha, file: (path) => files.get(path) };
  }

  /**
   * Remember the head a write of this process just produced.
   * @param files the files this write committed, with their exact text.
   * @param parentSha the commit the write was made on. The files remembered for that parent carry
   *   over (this write left them as they were) only when it is the head remembered now; any other
   *   parent means the branch moved in between and nothing else about it is known.
   */
  recordHead(
    head: BranchHead,
    files: ReadonlyMap<string, PinnedFile>,
    parentSha: string | undefined
  ): void {
    const carried =
      this.head && parentSha !== undefined && parentSha === this.head.commitSha
        ? this.head.files
        : undefined;
    this.head = {
      ...head,
      files: new Map([...(carried ?? []), ...files]),
      expiresAt: this.now() + HEAD_TTL_MS,
    };
  }

  /** Forget the remembered head: another writer moved the branch, or it is no longer trusted. */
  forgetHead(): void {
    this.head = undefined;
  }

  /**
   * Record a committed Contents API write: pin the new blob (read-your-writes) and remember the
   * commit it produced as the branch head (the response carries the commit and its tree).
   */
  recordContentsWrite(
    path: string,
    previousSha: string | undefined,
    response: unknown,
    text: string
  ): void {
    const sha = writtenSha(response);
    if (sha) this.recordWrite(path, previousSha, { sha, text });
    const commit = (
      response as
        | {
            data?: {
              commit?: { sha?: unknown; parents?: { sha?: unknown }[] };
            };
          }
        | undefined
    )?.data?.commit;
    const commitSha = commit?.sha;
    const parent = commit?.parents?.[0]?.sha;
    if (typeof commitSha === "string") {
      this.recordHead(
        { commitSha },
        new Map(sha ? [[path, { sha, text }]] : []),
        typeof parent === "string" ? parent : undefined
      );
    } else {
      this.forgetHead();
    }
  }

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
