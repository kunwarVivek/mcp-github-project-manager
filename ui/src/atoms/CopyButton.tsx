import { useEffect, useRef, useState } from "react";
import { Button } from "./Button";

type CopyState = "idle" | "copied" | "failed";

/** Copies text to the clipboard. The page itself never runs what it copies. */
export function CopyButton({
  text,
  label = "Copy",
  what,
}: {
  text: string;
  label?: string;
  what: string;
}) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2000);
  };

  return (
    <span className="copy">
      <Button onClick={copy} aria-label={`${label} ${what}`}>
        {state === "copied" ? "Copied" : label}
      </Button>
      <span className="copy__status" role="status">
        {state === "copied"
          ? `${what} copied`
          : state === "failed"
            ? "Copy blocked: select the text instead"
            : ""}
      </span>
    </span>
  );
}
