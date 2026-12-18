/** What blocker detection needs to know about an issue. */
export interface BlockerSubject {
  body: string;
  /** Label names. */
  labels: readonly string[];
  /** Native `blockedBy` edges, when the issue was read with them. */
  blockedBy?: { nodes: ReadonlyArray<{ number: number; state?: string }> };
}

/**
 * The issue numbers a body declares as blockers: `Blocked by #1, #2`, `Blocker: 3`,
 * `Depends on 4 and 5`, `Depends: 6` (the emulation that predates the native edge).
 */
export function declaredBlockerNumbers(body: string): number[] {
  const referenceList = String.raw`#?\d+(?:\s*(?:,|and|&)\s*#?\d+)*`;
  const patterns = [
    new RegExp(String.raw`blocked\s+by\s+(${referenceList})`, "gi"),
    new RegExp(String.raw`blocker\s*:\s*(${referenceList})`, "gi"),
    new RegExp(String.raw`depends\s+on\s+(${referenceList})`, "gi"),
    new RegExp(String.raw`depends\s*:\s*(${referenceList})`, "gi"),
  ];
  const numbers: number[] = [];
  for (const pattern of patterns) {
    for (const match of body.matchAll(pattern)) {
      for (const ref of match[1]?.match(/#?\d+/g) ?? []) numbers.push(Number(ref.replace("#", "")));
    }
  }
  return numbers;
}

/**
 * Detect whether an issue declares blockers that are still open.
 *
 * The native `blockedBy` edge is authoritative; the label and body
 * references (`Blocked by #N`, `Depends on #N`, a `blocked` label) are the
 * emulation that predates the native edge and are still honoured, so a
 * board wired up before the edge exists keeps working.
 *
 * @param openNumbers - numbers of the issues known to be open (the pool read).
 */
export function hasOpenBlocker(issue: BlockerSubject, openNumbers: ReadonlySet<number>): boolean {
  const nativeBlockers = issue.blockedBy?.nodes ?? [];
  if (
    nativeBlockers.some((blocker) => blocker.state === "OPEN" || openNumbers.has(blocker.number))
  ) {
    return true;
  }

  const labels = issue.labels.map((l) => l.toLowerCase());
  if (labels.includes("blocked")) return true;
  return declaredBlockerNumbers(issue.body).some((number) => openNumbers.has(number));
}
