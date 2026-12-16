import { z } from "zod";
import { type HealthVerdict, worstVerdict } from "./health";

/** GitHub Projects v2 status-update statuses. */
export const ProjectStatusSchema = z.enum([
  "ON_TRACK",
  "AT_RISK",
  "OFF_TRACK",
  "COMPLETE",
  "INACTIVE",
]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const StatusUpdateDraftSchema = z.object({
  suggestedStatus: ProjectStatusSchema,
  rationale: z.array(z.string().min(1)).min(1),
  /** Markdown, ready to pass as `body` to manage_status_updates create. */
  body: z.string().min(1),
  targetDate: z.iso.date().optional(),
});
export type StatusUpdateDraft = z.infer<typeof StatusUpdateDraftSchema>;

const STATUS_BY_VERDICT: Record<HealthVerdict, ProjectStatus> = {
  on_track: "ON_TRACK",
  at_risk: "AT_RISK",
  off_track: "OFF_TRACK",
  done: "COMPLETE",
  unknown: "INACTIVE",
};

/**
 * Suggests a project status from component verdicts: the worst of off_track /
 * at_risk / on_track wins; all `done` is COMPLETE; nothing judgeable is INACTIVE.
 */
export function suggestProjectStatus(verdicts: readonly HealthVerdict[]): ProjectStatus {
  return STATUS_BY_VERDICT[worstVerdict(verdicts)];
}

export interface StatusBodySections {
  /** What changed since the last posted update; rendered first and only when present. */
  changes?: readonly string[];
  shipped: readonly string[];
  inFlight: readonly string[];
  risks: readonly string[];
  asks: readonly string[];
}

/** Markdown body; empty sections are omitted, never rendered as empty headings. */
export function composeStatusBody(sections: StatusBodySections): string {
  const block = (title: string, lines: readonly string[]) =>
    lines.length === 0 ? "" : `## ${title}\n${lines.map((l) => `- ${l}`).join("\n")}\n`;
  const body = [
    block("Changed since the last update", sections.changes ?? []),
    block("Shipped", sections.shipped),
    block("In flight", sections.inFlight),
    block("Risks", sections.risks),
    block("Asks", sections.asks),
  ]
    .filter((b) => b !== "")
    .join("\n");
  return body === "" ? "No notable changes this period." : body.trimEnd();
}
