import type { LiveStatus as Status } from "../lib/live";

/** The glyph differs per state, so the indicator never rests on colour alone. */
const TEXT: Record<Status, { label: string; detail: string; icon: string }> = {
  connecting: { label: "Connecting", detail: "Opening the live update stream.", icon: "◌" },
  live: { label: "Live", detail: "Changes arrive as they happen.", icon: "●" },
  reconnecting: {
    label: "Reconnecting",
    detail: "The stream dropped. Showing the last data received.",
    icon: "↻",
  },
  unavailable: {
    label: "Live updates off",
    detail: "Reload the page to refresh the data.",
    icon: "○",
  },
};

export function LiveStatus({ status }: { status: Status }) {
  const { label, detail, icon } = TEXT[status];
  return (
    <p className={`live live--${status}`} role="status" title={detail}>
      <span className="live__icon" aria-hidden="true">
        {icon}
      </span>{" "}
      <span className="live__label">{label}</span>
      <span className="sr-only">. {detail}</span>
    </p>
  );
}
