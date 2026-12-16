import type {
  DashboardAuditSummary,
  DashboardMeta,
  DashboardPolicy,
  DashboardProjects,
  DashboardSetup,
} from "../../../src/domain/dashboard/api";
import type { Tone } from "./briefs";
import { formatDate, formatMinutes, humanize, pluralize } from "./format";

type Capability = DashboardSetup["capabilities"][number];

const CAPABILITY_LABEL: Record<Capability["capability"], string> = {
  worker_loop: "Agent work loop",
  review_gate: "Review gate",
  ai_planning: "AI planning",
  events: "Events and webhooks",
  dashboard: "Dashboard",
  remote_mcp: "Remote MCP",
};

const STATUS_VIEW: Record<Capability["status"], { label: string; tone: Tone }> = {
  unavailable: { label: "Unavailable", tone: "bad" },
  degraded: { label: "Degraded", tone: "warn" },
  ready: { label: "Ready", tone: "good" },
};

export interface SetupRow {
  capability: Capability["capability"];
  label: string;
  statusLabel: string;
  tone: Tone;
  fix?: string;
  findingIds: string[];
}

export interface SetupModel {
  /** Broken first; `ready` is last. */
  rows: SetupRow[];
  verdict: { label: string; tone: Tone; reason: string };
}

/** What the platform can do today, worst first, with the one verdict a reader needs before the detail. */
export function setupModel(setup: DashboardSetup): SetupModel {
  const rank = { unavailable: 0, degraded: 1, ready: 2 } as const;
  const rows = [...setup.capabilities]
    .sort((a, b) => rank[a.status] - rank[b.status])
    .map((c) => ({
      capability: c.capability,
      label: CAPABILITY_LABEL[c.capability],
      statusLabel: STATUS_VIEW[c.status].label,
      tone: STATUS_VIEW[c.status].tone,
      fix: c.fix,
      findingIds: c.findingIds,
    }));
  const broken = setup.capabilities.filter((c) => c.status === "unavailable").length;
  const degraded = setup.capabilities.filter((c) => c.status === "degraded").length;
  const verdict =
    broken > 0
      ? {
          label: "Needs setup",
          tone: "bad" as const,
          reason: `${pluralize(broken, "capability")} unavailable${degraded > 0 ? `, ${degraded} degraded` : ""}.`,
        }
      : degraded > 0
        ? {
            label: "Degraded",
            tone: "warn" as const,
            reason: `${pluralize(degraded, "capability")} working with limits.`,
          }
        : setup.capabilities.length === 0
          ? {
              label: "Unknown",
              tone: "neutral" as const,
              reason: "The server reported no capabilities.",
            }
          : { label: "Ready", tone: "good" as const, reason: "Every capability is ready." };
  return { rows, verdict };
}

export interface ThresholdRow {
  key: string;
  label: string;
  /** The effective value with its unit: "3 days", "20%", "2 ×". */
  value: string;
  /** The team changed it from the default. */
  overridden: boolean;
}

export interface ThresholdsModel {
  /** "2 of 37 thresholds changed by the team". */
  summary: string;
  /** Changed ones first, then the defaults; each key once. */
  changed: ThresholdRow[];
  defaults: ThresholdRow[];
}

/** `wipLimit` -> "Wip limit", `cycleTimeP90Multiple` -> "Cycle time p90 multiple". */
export function thresholdLabel(key: string): string {
  const words = key
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([a-z])(\d)/g, "$1 $2")
    .toLowerCase();
  return words === "" ? words : words[0]?.toUpperCase() + words.slice(1);
}

/** The value in the unit its name carries (Minutes, Hours, Days, a fraction as a percent, a multiple). */
export function thresholdValue(key: string, value: number): string {
  if (/Minutes$/.test(key)) return formatMinutes(value);
  if (/Hours$/.test(key)) return formatMinutes(value * 60);
  if (/Days$/.test(key)) return pluralize(value, "day");
  if (/(Fraction|Share|OnTrack|AtRisk)$/.test(key)) return `${Math.round(value * 1000) / 10}%`;
  if (/Multiple$/.test(key)) return `${value} ×`;
  return String(value);
}

/** The effective insight thresholds, the team's changes first so a reader sees what deviates from the defaults. */
export function thresholdsModel(
  report: DashboardPolicy["team"]["insightThresholds"]
): ThresholdsModel {
  const changedKeys = new Set<string>(report.overridden);
  const rows = Object.entries(report.effective).map(([key, value]) => ({
    key,
    label: thresholdLabel(key),
    value: thresholdValue(key, value as number),
    overridden: changedKeys.has(key),
  }));
  return {
    summary:
      changedKeys.size === 0
        ? `All ${rows.length} thresholds are at their defaults`
        : `${changedKeys.size} of ${rows.length} thresholds changed by the team`,
    changed: rows.filter((row) => row.overridden),
    defaults: rows.filter((row) => !row.overridden),
  };
}

export interface PolicyModel {
  mode: { label: string; tone: Tone; reason: string };
  deny: string[];
  denySource: string;
  workLoop: Array<{ label: string; on: boolean; hint: string }>;
  stale: string;
  reclaim: string;
  ackTtl: string;
  audit: string;
  updated?: string;
  reviewSla: string;
  thresholds: ThresholdsModel;
  repos: { configured: string; allowList: string[]; summary: string };
}

export function policyModel(policy: DashboardPolicy): PolicyModel {
  const { actions, team, stale, audit } = policy;
  const roles = Object.entries(stale.insightsAndBriefs.perRole);
  return {
    mode: actions.readOnly
      ? {
          label: "Read-only",
          tone: "warn",
          reason: "Every write is refused, including acknowledging from this dashboard.",
        }
      : {
          label: "Writes allowed",
          tone: "good",
          reason:
            actions.deny.length > 0
              ? `${pluralize(actions.deny.length, "action")} denied by name.`
              : "No action is denied by name.",
        },
    deny: [...actions.deny],
    denySource: actions.source,
    workLoop: [
      {
        label: "Review required to complete",
        on: team.workLoop.requireReview,
        hint: "A task completes only through an approved review.",
      },
      {
        label: "Linked PR required",
        on: team.workLoop.requireLinkedPr,
        hint: "A submission must reference a PR that closes the issue.",
      },
      {
        label: "Reviewer role required",
        on: team.workLoop.reviewerRoleRequired,
        hint: "Only reviewer agents may approve or reject.",
      },
    ],
    stale: `Silent ${formatMinutes(stale.insightsAndBriefs.defaultMinutes)} marks an agent stale${roles.length > 0 ? `; ${roles.map(([role, m]) => `${role} ${formatMinutes(m)}`).join(", ")}` : ""}`,
    reclaim: stale.reclaim.enabled
      ? `On: claims held by an agent silent ${formatMinutes(stale.reclaim.afterMinutes)} return to the pool`
      : "Off: stale claims are reclaimed by hand",
    ackTtl: `An acknowledgement hides an insight for ${formatMinutes(team.insights.ackTtlHours * 60)} by default`,
    audit: audit.enabled ? "On" : "Off: writes are not recorded",
    thresholds: thresholdsModel(team.insightThresholds),
    reviewSla: `Work waiting more than ${formatMinutes(policy.review.slaHours * 60)} for a verdict breaches the review SLA`,
    repos: {
      configured: policy.repos.configured,
      allowList: policy.repos.allowList,
      summary:
        policy.repos.allowList.length === 0
          ? "Only the configured repository"
          : `The configured repository and ${pluralize(policy.repos.allowList.length, "allow-listed entry", "allow-listed entries")}`,
    },
    updated: team.updatedAt === undefined ? undefined : formatDate(team.updatedAt),
  };
}

const AUTH_LABEL: Record<DashboardMeta["authMode"], string> = {
  token: "Shared token",
  oauth: "OAuth",
  none: "None (open listener)",
};

export interface AuthModel {
  mode: string;
  actor: string;
  note?: string;
}

/** Who the server believes this viewer is, and what that allows. */
export function authModel(meta: DashboardMeta): AuthModel {
  return {
    mode: AUTH_LABEL[meta.authMode],
    actor: meta.actor ?? "Not identified",
    note:
      meta.authMode === "none"
        ? "Viewers are not identified, so acknowledging and snoozing are turned off."
        : meta.authMode === "token"
          ? "Every viewer shares one identity, so the audit log cannot tell people apart."
          : undefined,
  };
}

export interface CountRow {
  key: string;
  count: number;
  /** 0..100 relative to the largest count in the list, for the bar. */
  share: number;
}

function countRows(rows: ReadonlyArray<{ key: string; count: number }>): CountRow[] {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return rows.map((r) => ({
    key: r.key,
    count: r.count,
    share: Math.round((r.count / max) * 100),
  }));
}

export interface AuditModel {
  window: string;
  total: number;
  /** The loudest signal first: refusals and errors say what is going wrong. */
  headline: { label: string; tone: Tone };
  byActor: CountRow[];
  byTool: CountRow[];
  refusals: CountRow[];
  errors: CountRow[];
}

export function auditModel(summary: DashboardAuditSummary): AuditModel {
  const refused = summary.refusals.reduce((n, r) => n + r.count, 0);
  const failed = summary.errors.reduce((n, r) => n + r.count, 0);
  const headline =
    summary.total === 0
      ? { label: "No writes recorded in the window", tone: "neutral" as const }
      : failed > 0
        ? {
            label: `${pluralize(failed, "error")} and ${pluralize(refused, "refusal")} in ${pluralize(summary.total, "write")}`,
            tone: "bad" as const,
          }
        : refused > 0
          ? {
              label: `${pluralize(refused, "refusal")} in ${pluralize(summary.total, "write")}`,
              tone: "warn" as const,
            }
          : {
              label: `${pluralize(summary.total, "write")}, none refused or failed`,
              tone: "good" as const,
            };
  return {
    window: `${formatDate(summary.window.from)} to ${formatDate(summary.window.to)}`,
    total: summary.total,
    headline,
    byActor: countRows(summary.byActor),
    byTool: countRows(summary.byTool),
    refusals: countRows(summary.refusals),
    errors: countRows(summary.errors),
  };
}

export interface ProjectRow {
  id: string;
  title: string;
  number: number;
  url: string;
  isDefault: boolean;
  state: string;
  updated: string;
}

/** The repository's projects; the one the dashboard reads is marked and listed first. */
export function projectRows(projects: DashboardProjects, defaultId: string | null): ProjectRow[] {
  return projects.items
    .map((p) => ({
      id: p.id,
      title: p.title,
      number: p.number,
      url: p.url,
      isDefault: p.id === defaultId,
      state: p.closed ? "Closed" : humanize(String(p.status ?? "active")),
      updated: formatDate(p.updatedAt),
    }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}
