import { Badge, type BadgeTone, Code, CopyButton } from "../atoms";
import type { ToolCallModel } from "../lib/digest";

const EFFECT_TONE: Record<ToolCallModel["effect"], BadgeTone> = {
  read: "neutral",
  write: "warn",
  destructive: "bad",
};

/** A recommended call: why, what it does to the world, and the exact text to send. Never executed here. */
export function ToolCallBlock({ call }: { call: ToolCallModel }) {
  return (
    <div className="toolcall">
      <div className="toolcall__head">
        <p className="toolcall__reason">{call.reason}</p>
        <Badge tone={EFFECT_TONE[call.effect]}>
          {call.effect === "read"
            ? "Read only"
            : call.effect === "write"
              ? "Changes data"
              : "Destructive"}
        </Badge>
      </div>
      <Code text={call.text} label={`Tool call ${call.tool}`} />
      <CopyButton text={call.text} label="Copy call" what={`${call.tool} call`} />
    </div>
  );
}
