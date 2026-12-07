import type { LiveStatus as Status } from "../lib/live";

const TEXT: Record<Status, { label: string; detail: string }> = {
  connecting: { label: "Connecting", detail: "Opening the live update stream." },
  live: { label: "Live", detail: "Changes arrive as they happen." },
  reconnecting: {
    label: "Reconnecting",
    detail: "The stream dropped. Showing the last data received.",
  },
  unavailable: { label: "Live updates off", detail: "Reload the page to refresh the data." },
};

export function LiveStatus({ status }: { status: Status }) {
  const { label, detail } = TEXT[status];
  return (
    <p className={`live live--${status}`} role="status" title={detail}>
      <span className="live__label">{label}</span>
      <span className="sr-only">. {detail}</span>
    </p>
  );
}
