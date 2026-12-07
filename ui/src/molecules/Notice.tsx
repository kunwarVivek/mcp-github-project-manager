import type { ReactNode } from "react";

/** An inline message: `caution` for a lower-bound result or a refresh failure, `info` otherwise. */
export function Notice({
  tone = "info",
  children,
}: {
  tone?: "info" | "caution";
  children: ReactNode;
}) {
  return (
    <p className={`notice notice--${tone}`} role={tone === "caution" ? "alert" : "note"}>
      {children}
    </p>
  );
}
