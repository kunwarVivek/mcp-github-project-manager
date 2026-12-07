const MINUTE = 60_000;

export function humanize(identifier: string): string {
  const text = identifier.replace(/[_-]+/g, " ").trim();
  return text === "" ? text : text[0]?.toUpperCase() + text.slice(1).toLowerCase();
}

export function formatMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 1) return "under a minute";
  if (total < 60) return `${total} min`;
  const hours = Math.floor(total / 60);
  if (hours < 48) {
    const rest = total % 60;
    return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
  }
  return `${Math.floor(hours / 24)} d`;
}

/** "5 min ago" / "in 3 h": the distance between an ISO instant and `now`. */
export function formatRelative(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const minutes = (at - now.getTime()) / MINUTE;
  const span = formatMinutes(Math.abs(minutes));
  if (Math.abs(minutes) < 1) return "just now";
  return minutes < 0 ? `${span} ago` : `in ${span}`;
}

export function formatDate(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleDateString("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(count));
}

const PLURAL_RULES = new Intl.PluralRules("en");

/** "1 day" / "6 days": the noun agrees with the count (Intl.PluralRules, English). */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${PLURAL_RULES.select(count) === "one" ? singular : plural}`;
}

const COUNT_FORMAT = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

/** A measured quantity (points, items) with at most one decimal: "9.1", never "9.1111". */
export function formatCount(value: number): string {
  return COUNT_FORMAT.format(value);
}

export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
}
