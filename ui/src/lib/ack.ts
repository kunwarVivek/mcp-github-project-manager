const HOUR = 3_600_000;

export interface Preset {
  hours: number;
  label: string;
}

/** How long an acknowledgement hides an insight before it may resurface. */
export const ACK_PRESETS: readonly Preset[] = [
  { hours: 24, label: "1 day" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "1 week" },
  { hours: 720, label: "30 days" },
];

export const SNOOZE_PRESETS: readonly Preset[] = [
  { hours: 4, label: "4 hours" },
  { hours: 24, label: "1 day" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "1 week" },
];

/** The instant a snooze of `hours` from `now` ends, as the ISO string the API takes. */
export function snoozeUntil(now: Date, hours: number): string {
  return new Date(now.getTime() + hours * HOUR).toISOString();
}

/**
 * Why writes are off for this viewer, or undefined when they are allowed. A read-only policy
 * and an unauthenticated listener both refuse writes; saying which beats a dead button.
 */
export function writeDisabledReason(input: {
  authMode?: string;
  readOnly?: boolean;
}): string | undefined {
  if (input.readOnly) return "The server is in read-only mode, so acknowledging is turned off.";
  if (input.authMode === "none") {
    return "This server does not identify viewers, so acknowledging is turned off.";
  }
  return undefined;
}
