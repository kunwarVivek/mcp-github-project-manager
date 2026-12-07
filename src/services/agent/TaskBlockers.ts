/** What blocker detection needs to know about an issue. */
export interface BlockerSubject {
  body: string;
  /** Label names. */
  labels: readonly string[];
  /** Native `blockedBy` edges, when the issue was read with them. */
  blockedBy?: { nodes: ReadonlyArray<{ number: number; state?: string }> };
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
  const body = issue.body;

  const referenceList = String.raw`#?\d+(?:\s*(?:,|and|&)\s*#?\d+)*`;
  const patterns = [
    new RegExp(String.raw`blocked\s+by\s+(${referenceList})`, "gi"),
    new RegExp(String.raw`blocker\s*:\s*(${referenceList})`, "gi"),
    new RegExp(String.raw`depends\s+on\s+(${referenceList})`, "gi"),
    new RegExp(String.raw`depends\s*:\s*(${referenceList})`, "gi"),
  ];
  for (const pattern of patterns) {
    let match = pattern.exec(body);
    while (match !== null) {
      const refs = match[1]?.match(/#?\d+/g) ?? [];
      if (refs.some((ref) => openNumbers.has(Number(ref.replace("#", ""))))) {
        return true;
      }
      match = pattern.exec(body);
    }
  }
  return false;
}
