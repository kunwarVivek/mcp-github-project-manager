/**
 * Preformatted text. Focusable so keyboard users can scroll a long call.
 * `grow` text (a draft to read, not a call to copy) grows to its full height instead of scrolling.
 */
export function Code({
  text,
  label,
  grow = false,
}: {
  text: string;
  label: string;
  grow?: boolean;
}) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard reachable
    <section className={grow ? "code code--document" : "code"} aria-label={label} tabIndex={0}>
      <pre>
        <code>{text}</code>
      </pre>
    </section>
  );
}
