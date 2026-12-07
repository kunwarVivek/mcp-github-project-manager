/** Placeholder lines in the shape of what is loading. Announced once, not per line. */
export function Skeleton({ lines = 3, label }: { lines?: number; label: string }) {
  return (
    <div className="skeleton" role="status" aria-label={label}>
      {Array.from({ length: lines }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder lines have no identity
        <div key={`line-${i}`} className="skeleton__line" aria-hidden="true" />
      ))}
    </div>
  );
}
