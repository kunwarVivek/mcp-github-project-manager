import type { ToolCallModel } from "../lib/digest";
import { ToolCallBlock } from "./ToolCallBlock";

/**
 * The calls to paste into an agent, tucked under one summary so the evidence stays first.
 * `open` shows them at once for the single call a page is built around.
 */
export function NextCalls({
  calls,
  label = "Calls to send",
  open = false,
}: {
  calls: readonly ToolCallModel[];
  label?: string;
  open?: boolean;
}) {
  if (calls.length === 0) return null;
  return (
    <details className="table__details" open={open}>
      <summary>
        {label} <span className="num">({calls.length})</span>
      </summary>
      {calls.map((call) => (
        <ToolCallBlock key={call.text} call={call} />
      ))}
    </details>
  );
}
