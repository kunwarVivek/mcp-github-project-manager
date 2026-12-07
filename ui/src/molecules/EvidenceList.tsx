export function EvidenceList({ items }: { items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="evidence" aria-label="Evidence">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}
