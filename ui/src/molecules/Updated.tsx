import { useNow } from "../app/useNow";
import { formatRelative } from "../lib/format";

/** When the panel's data last arrived; refreshes with `useNow`. */
export function Updated({ at }: { at: Date }) {
  const now = useNow();
  return (
    <p className="updated">
      Updated <time dateTime={at.toISOString()}>{formatRelative(at.toISOString(), now)}</time>
    </p>
  );
}
