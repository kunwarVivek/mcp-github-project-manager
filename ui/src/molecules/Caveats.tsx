import { Notice } from "./Notice";

/** What a brief could not measure or had to approximate. Every panel renders its caveats through here. */
export function Caveats({ items }: { items: readonly string[] }) {
  return (
    <>
      {items.map((caveat) => (
        <Notice key={caveat} tone="caution">
          {caveat}
        </Notice>
      ))}
    </>
  );
}
