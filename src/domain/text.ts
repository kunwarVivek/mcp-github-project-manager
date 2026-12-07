/**
 * Count-aware prose for user-facing messages. Server text is read as-is by agents and the
 * dashboard, so it must agree in number ("1 item", "3 items"), never "item(s)".
 */

/** `plural(1, "item")` → "item"; `plural(3, "item")` → "items"; irregular: `plural(2, "entry", "entries")`. */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

/** `countOf(1, "item")` → "1 item"; `countOf(3, "item")` → "3 items"; `countOf(0, "item")` → "0 items". */
export function countOf(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${plural(count, singular, pluralForm)}`;
}
