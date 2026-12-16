import type { ReactNode } from "react";
import type { Tone } from "../lib/briefs";
import { formatDate, formatRelative } from "../lib/format";

export interface TimelineEntry {
  id: string;
  /** ISO instant. */
  at: string;
  title: ReactNode;
  detail?: ReactNode;
  tone?: Tone;
}

/** Events in the order given (the caller sorts), each with a machine-readable time and a relative label. */
export function Timeline({
  entries,
  now = new Date(),
  empty = "No events yet.",
}: {
  entries: readonly TimelineEntry[];
  now?: Date;
  empty?: ReactNode;
}) {
  if (entries.length === 0) return <p className="timeline__empty">{empty}</p>;
  return (
    <ol className="timeline">
      {entries.map((entry) => (
        <li className={`timeline__item timeline__item--${entry.tone ?? "neutral"}`} key={entry.id}>
          <time className="timeline__time" dateTime={entry.at} title={formatDate(entry.at)}>
            {formatRelative(entry.at, now)}
          </time>
          <div className="timeline__body">
            <p className="timeline__title">{entry.title}</p>
            {entry.detail !== undefined ? <p className="timeline__detail">{entry.detail}</p> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
