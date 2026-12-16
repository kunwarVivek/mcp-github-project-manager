/**
 * Priority score derived from issue labels.
 * Supports both `P0`-`P3` and `priority:critical|high|medium|low` conventions.
 */
export function labelPriorityScore(labels: string[]): number {
  let score = 0;
  for (const label of labels) {
    const normalized = label.toLowerCase();
    if (
      /^p0$/.test(normalized) ||
      normalized.includes("priority:critical") ||
      normalized.includes("priority:urgent")
    )
      score = Math.max(score, 4);
    else if (/^p1$/.test(normalized) || normalized.includes("priority:high"))
      score = Math.max(score, 3);
    else if (/^p2$/.test(normalized) || normalized.includes("priority:medium"))
      score = Math.max(score, 2);
    else if (/^p3$/.test(normalized) || normalized.includes("priority:low"))
      score = Math.max(score, 1);
  }
  return score;
}
