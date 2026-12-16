import { useId, useState } from "react";
import { Button } from "../atoms";
import { ACK_PRESETS, SNOOZE_PRESETS, snoozeUntil } from "../lib/ack";
import { formatDate, formatRelative } from "../lib/format";

export interface AckState {
  by: string;
  at: string;
  expiresAt?: string;
}

export interface SnoozeState {
  by: string;
  until: string;
}

/**
 * Acknowledge (with how long it stays hidden), snooze until later, or undo a snooze, for one
 * insight and one role. Presentational: the page owns the calls and passes `busy`/`error` back.
 * `disabledReason` turns every control off and says why in text, never just a dead button.
 */
export function AckSnoozeControl({
  ack,
  snooze,
  disabledReason,
  busy = false,
  error,
  defaultTtlHours = 168,
  now = new Date(),
  onAck,
  onSnooze,
  onUnsnooze,
}: {
  ack?: AckState;
  snooze?: SnoozeState;
  disabledReason?: string;
  busy?: boolean;
  error?: string;
  defaultTtlHours?: number;
  now?: Date;
  onAck(ttlHours: number): void;
  onSnooze(untilIso: string): void;
  onUnsnooze(): void;
}) {
  const prefix = useId();
  const reasonId = `${prefix}-reason`;
  const [ttl, setTtl] = useState(
    ACK_PRESETS.some((p) => p.hours === defaultTtlHours) ? defaultTtlHours : 168
  );
  const [snoozeHours, setSnoozeHours] = useState(24);
  const off = disabledReason !== undefined || busy;
  const describedBy = disabledReason !== undefined ? reasonId : undefined;

  return (
    <fieldset className="ack" aria-busy={busy}>
      <legend className="sr-only">Acknowledge or snooze</legend>
      {ack !== undefined ? (
        <p className="ack__state">
          Acknowledged by {ack.by} {formatRelative(ack.at, now)}
          {ack.expiresAt !== undefined
            ? `; resurfaces ${formatDate(ack.expiresAt)}`
            : "; stays hidden unless it worsens"}
          .
        </p>
      ) : null}
      {snooze !== undefined ? (
        <div className="ack__row">
          <p className="ack__state">
            Snoozed until {formatDate(snooze.until)} ({formatRelative(snooze.until, now)}) by{" "}
            {snooze.by}.
          </p>
          <Button onClick={onUnsnooze} disabled={off} aria-describedby={describedBy}>
            Unsnooze
          </Button>
        </div>
      ) : null}
      {ack === undefined ? (
        <div className="ack__row">
          <label className="ack__label" htmlFor={`${prefix}-ttl`}>
            Hide for
          </label>
          <select
            className="ack__select"
            id={`${prefix}-ttl`}
            value={ttl}
            disabled={off}
            onChange={(e) => setTtl(Number(e.target.value))}
          >
            {ACK_PRESETS.map((p) => (
              <option key={p.hours} value={p.hours}>
                {p.label}
              </option>
            ))}
          </select>
          <Button onClick={() => onAck(ttl)} disabled={off} aria-describedby={describedBy}>
            Acknowledge
          </Button>
        </div>
      ) : null}
      {snooze === undefined ? (
        <div className="ack__row">
          <label className="ack__label" htmlFor={`${prefix}-snooze`}>
            Snooze for
          </label>
          <select
            className="ack__select"
            id={`${prefix}-snooze`}
            value={snoozeHours}
            disabled={off}
            onChange={(e) => setSnoozeHours(Number(e.target.value))}
          >
            {SNOOZE_PRESETS.map((p) => (
              <option key={p.hours} value={p.hours}>
                {p.label}
              </option>
            ))}
          </select>
          <Button
            onClick={() => onSnooze(snoozeUntil(now, snoozeHours))}
            disabled={off}
            aria-describedby={describedBy}
          >
            Snooze
          </Button>
        </div>
      ) : null}
      {disabledReason !== undefined ? (
        <p className="ack__reason" id={reasonId}>
          {disabledReason}
        </p>
      ) : null}
      {error !== undefined ? (
        <p className="ack__error" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
