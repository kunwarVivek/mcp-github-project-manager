import { stripIdempotencyMarker } from "../../../domain/idempotency-marker";
import { countOf } from "../../../domain/text";
import type { Issue, Sprint } from "../../../domain/types";
import { getLogger, type ILogger } from "../../../infrastructure/logger";
import type { ProjectManagementService } from "../../ProjectManagementService";
import { InputSanitizer } from "../../utils/InputSanitizer";
import { TokenCounter } from "../TokenCounter";
import {
  currentRecorder,
  type GroundingGap,
  type GroundingSource,
  type GroundingSourceKind,
} from "./response-meta";

/** Default token budget for all grounding of one prompt. */
export const DEFAULT_GROUNDING_BUDGET_TOKENS = 3000;
const DEFAULT_BACKLOG_LIMIT = 50;
const DEFAULT_LABEL_LIMIT = 100;
/** Characters of an issue body quoted for explicitly requested issues. */
const BODY_EXCERPT_CHARS = 400;
const TITLE_CHARS = 160;

export interface GroundingRequest {
  /** The active sprint and its issues. */
  sprint?: { projectId?: string };
  /** Open issues (the backlog), newest first. */
  backlog?: { limit?: number };
  /**
   * Specific issues with a body excerpt: by number (`"42"`) or node id, or
   * already-loaded issues (no second read).
   */
  issues?: { ids: string[] } | { loaded: Issue[] };
  /** Open milestones (so a suggested milestone is a real one). */
  milestones?: boolean;
  /** The repository label catalog (so suggestions use labels that exist). */
  labels?: boolean;
  /** Total token budget across all sources. Default {@link DEFAULT_GROUNDING_BUDGET_TOKENS}. */
  budgetTokens?: number;
}

export interface GroundedContext {
  /** Prompt-ready text; empty when nothing could be loaded. */
  text: string;
  sources: GroundingSource[];
  /** Requested sources that could not be read; the prompt runs without them. */
  gaps: GroundingGap[];
  /** Estimated tokens of `text`. */
  tokens: number;
  /** Labels of the catalog when `labels` was requested and loaded (for validating AI output). */
  labelCatalog?: string[];
  /** Issue numbers the prompt mentions (for rejecting hallucinated references in AI output). */
  issueNumbers: Set<number>;
  /** Full label records (name, description, color) when `labels` was loaded. */
  labelEntries?: Array<{ name: string; description?: string; color?: string }>;
  /** Titles of the milestones in the prompt, when requested and loaded. */
  milestoneTitles?: string[];
}

interface Section {
  source: GroundingSource;
  header: string;
  lines: string[];
  totalAvailable: number;
  /** The read itself was capped (e.g. backlog limit) before budgeting. */
  readTruncated: boolean;
  /** Issue numbers rendered in `lines`, in order (parallel to `lines` when set). */
  lineIssueNumbers?: number[];
  /** Raw names of the entries (labels, milestone titles), for validating AI output. */
  names?: string[];
  labelEntries?: Array<{ name: string; description?: string; color?: string }>;
}

type SprintWithIssues = Sprint & { issueDetails?: Issue[] };

function oneLine(text: string, max: number): string {
  return InputSanitizer.sanitizeText(text, max * 2)
    .replace(/\s+/g, " ")
    .slice(0, max);
}

/** `#42 [open] Title — labels: a, b — @x`; the shared issue rendering. */
export function issueLine(issue: Issue, withBody = false): string {
  const parts = [
    `#${issue.number} [${String(issue.status).toLowerCase()}] ${oneLine(issue.title, TITLE_CHARS)}`,
  ];
  if (issue.labels.length > 0) parts.push(`labels: ${issue.labels.slice(0, 8).join(", ")}`);
  if (issue.assignees.length > 0) parts.push(`@${issue.assignees.slice(0, 3).join(", @")}`);
  let line = parts.join(" — ");
  if (withBody && issue.description) {
    line += `\n    ${oneLine(stripIdempotencyMarker(issue.description), BODY_EXCERPT_CHARS)}`;
  }
  return line;
}

/**
 * Take lines while they fit `budget` tokens (the header is always kept).
 * An omitted tail is announced so the model knows the list is partial.
 */
export function fitToBudget(
  header: string,
  lines: string[],
  budget: number
): { text: string; included: number; truncated: boolean } {
  let used = TokenCounter.estimate(header);
  const kept: string[] = [];
  for (const line of lines) {
    const cost = TokenCounter.estimate(line) + 1;
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  const omitted = lines.length - kept.length;
  const body = kept.length > 0 ? `\n${kept.join("\n")}` : "";
  const tail = omitted > 0 ? `\n(… ${omitted} more not shown: token budget)` : "";
  return { text: `${header}${body}${tail}`, included: kept.length, truncated: omitted > 0 };
}

/**
 * Loads real project data (sprint, backlog, issues, label catalog) as
 * token-budgeted prompt context, reusing the existing services — no new GitHub
 * query shapes. A source that cannot be read is reported as a gap and the
 * prompt proceeds without it; it never fails the AI call.
 *
 * Every loaded source and gap is recorded on the ambient AI recorder, so the
 * result's `AIResponseMeta.groundedOn` is exact.
 */
export class AIContextLoader {
  private readonly logger: ILogger;

  constructor(
    private readonly projectService: ProjectManagementService,
    logger?: ILogger
  ) {
    this.logger = logger ?? getLogger("AIContextLoader");
  }

  async load(request: GroundingRequest): Promise<GroundedContext> {
    const total = request.budgetTokens ?? DEFAULT_GROUNDING_BUDGET_TOKENS;
    const gaps: GroundingGap[] = [];
    const sections: Array<{
      kind: GroundingSourceKind;
      read: () => Promise<Section | undefined>;
    }> = [];

    const requested = request.issues;
    if (requested && ("loaded" in requested ? requested.loaded.length : requested.ids.length) > 0) {
      sections.push({ kind: "issues", read: () => this.readIssues(requested) });
    }
    if (request.sprint) {
      const projectId = request.sprint.projectId;
      sections.push({ kind: "sprint", read: () => this.readSprint(projectId) });
    }
    if (request.backlog) {
      const limit = request.backlog.limit ?? DEFAULT_BACKLOG_LIMIT;
      sections.push({ kind: "backlog", read: () => this.readBacklog(limit) });
    }
    if (request.milestones) {
      sections.push({ kind: "milestones", read: () => this.readMilestones() });
    }
    if (request.labels) {
      sections.push({ kind: "labels", read: () => this.readLabels() });
    }

    const rendered: string[] = [];
    const sources: GroundingSource[] = [];
    let labelCatalog: string[] | undefined;
    let milestoneTitles: string[] | undefined;
    let labelEntries: GroundedContext["labelEntries"];
    const issueNumbers = new Set<number>();
    let remaining = total;

    for (let i = 0; i < sections.length; i++) {
      const { kind, read } = sections[i];
      // Unused budget of an earlier, smaller source flows to the later ones.
      const share = Math.floor(remaining / (sections.length - i));
      try {
        const section = await read();
        if (!section) continue;
        const fitted = fitToBudget(section.header, section.lines, share);
        rendered.push(fitted.text);
        remaining -= TokenCounter.estimate(fitted.text);
        sources.push({
          ...section.source,
          items: fitted.included,
          truncated: fitted.truncated || section.readTruncated,
        });
        if (kind === "labels") {
          labelCatalog = section.names;
          labelEntries = section.labelEntries;
        }
        if (kind === "milestones") milestoneTitles = section.names;
        section.lineIssueNumbers?.slice(0, fitted.included).forEach((n) => {
          issueNumbers.add(n);
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Grounding source '${kind}' unavailable: ${reason}`);
        gaps.push({ source: kind, reason });
      }
    }

    const recorder = currentRecorder();
    recorder?.ground(...sources);
    recorder?.gap(...gaps);

    const text = rendered.join("\n\n");
    return {
      text,
      sources,
      gaps,
      tokens: TokenCounter.estimate(text),
      issueNumbers,
      ...(labelCatalog ? { labelCatalog } : {}),
      ...(labelEntries ? { labelEntries } : {}),
      ...(milestoneTitles ? { milestoneTitles } : {}),
    };
  }

  private async readIssues(request: { ids: string[] } | { loaded: Issue[] }): Promise<Section> {
    const found: Issue[] = [];
    const missing: string[] = [];
    if ("loaded" in request) {
      found.push(...request.loaded);
    } else {
      for (const id of request.ids) {
        const issue = await this.projectService.issues.getIssue(id);
        if (issue) found.push(issue);
        else missing.push(id);
      }
    }
    if (found.length === 0) {
      throw new Error(
        `none of the requested issues exist: ${"ids" in request ? request.ids.join(", ") : ""}`
      );
    }
    return {
      source: {
        source: "issues",
        ref: found.map((i) => `#${i.number}`).join(","),
        items: found.length,
        truncated: false,
      },
      header: `Referenced issues${missing.length > 0 ? ` (not found: ${missing.join(", ")})` : ""}:`,
      lines: found.map((i) => issueLine(i, true)),
      totalAvailable: found.length,
      readTruncated: false,
      lineIssueNumbers: found.map((i) => i.number),
    };
  }

  private async readSprint(projectId?: string): Promise<Section | undefined> {
    const sprint = (await this.projectService.sprints.getCurrentSprint(
      true,
      projectId
    )) as SprintWithIssues | null;
    if (!sprint) throw new Error("no active sprint");
    const issues = sprint.issueDetails ?? [];
    return {
      source: {
        source: "sprint",
        ref: sprint.title,
        items: issues.length,
        truncated: false,
      },
      header: `Current sprint "${oneLine(sprint.title, 80)}" (${sprint.startDate.slice(0, 10)} → ${sprint.endDate.slice(0, 10)}), ${countOf(issues.length, "issue")}:`,
      lines: issues.map((i) => issueLine(i)),
      totalAvailable: issues.length,
      readTruncated: false,
      lineIssueNumbers: issues.map((i) => i.number),
    };
  }

  private async readBacklog(limit: number): Promise<Section> {
    const page = await this.projectService.issues.listIssuesPage({ status: "open", limit });
    return {
      source: { source: "backlog", items: page.issues.length, truncated: page.truncated },
      header: `Open backlog (${page.issues.length} of ${page.totalCount} open issues):`,
      lines: page.issues.map((i) => issueLine(i)),
      totalAvailable: page.totalCount,
      readTruncated: page.truncated,
      lineIssueNumbers: page.issues.map((i) => i.number),
    };
  }

  private async readMilestones(): Promise<Section> {
    const milestones = await this.projectService.milestones.listMilestones("open");
    return {
      source: { source: "milestones", items: milestones.length, truncated: false },
      header: "Open milestones (use only these):",
      lines: milestones.map(
        (m) =>
          `${oneLine(m.title, 80)}${m.dueDate ? ` — due ${String(m.dueDate).slice(0, 10)}` : ""}`
      ),
      totalAvailable: milestones.length,
      readTruncated: false,
      names: milestones.map((m) => m.title),
    };
  }

  private async readLabels(): Promise<Section> {
    const labels = await this.projectService.labels.listLabels({ limit: DEFAULT_LABEL_LIMIT });
    return {
      source: { source: "labels", items: labels.length, truncated: false },
      header: "Existing repository labels (use only these):",
      lines: labels.map((l) =>
        l.description ? `${l.name} — ${oneLine(l.description, 80)}` : l.name
      ),
      totalAvailable: labels.length,
      readTruncated: labels.length >= DEFAULT_LABEL_LIMIT,
      names: labels.map((l) => l.name),
      labelEntries: labels.map((l) => ({
        name: l.name,
        ...(l.description ? { description: l.description } : {}),
        ...(l.color ? { color: l.color } : {}),
      })),
    };
  }
}
