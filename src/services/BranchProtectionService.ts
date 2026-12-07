import { type ListResult, listFromRestPage, restPageFromCursor } from "../domain/contract";
import type {
  BranchInfo,
  GitHubBranchProtectionRepository,
  RawBranchProtection,
} from "../infrastructure/github/repositories/GitHubBranchProtectionRepository";
import { type Attempt, attempt, refusalOf } from "./utils/refusal";
import { safeCall } from "./utils/safeCall";

/** Who may push / dismiss / bypass: logins, team slugs and app slugs. */
export interface ActorList {
  users?: string[];
  teams?: string[];
  apps?: string[];
}

/**
 * Branch protection in the shape GitHub's update call takes, so what
 * `getProtection` returns can be edited and sent back. `null` disables a rule.
 */
export interface ProtectionRules {
  required_status_checks?: {
    strict: boolean;
    contexts: string[];
    checks?: Array<{ context: string; app_id?: number }>;
  } | null;
  enforce_admins?: boolean | null;
  required_pull_request_reviews?: {
    dismissal_restrictions?: ActorList;
    dismiss_stale_reviews?: boolean;
    require_code_owner_reviews?: boolean;
    required_approving_review_count?: number;
    require_last_push_approval?: boolean;
    bypass_pull_request_allowances?: ActorList;
  } | null;
  restrictions?: { users: string[]; teams: string[]; apps?: string[] } | null;
  required_linear_history?: boolean;
  allow_force_pushes?: boolean | null;
  allow_deletions?: boolean;
  block_creations?: boolean;
  required_conversation_resolution?: boolean;
  lock_branch?: boolean;
  allow_fork_syncing?: boolean;
}

const RULE_KEYS = [
  "required_status_checks",
  "enforce_admins",
  "required_pull_request_reviews",
  "restrictions",
  "required_linear_history",
  "allow_force_pushes",
  "allow_deletions",
  "block_creations",
  "required_conversation_resolution",
  "lock_branch",
  "allow_fork_syncing",
] as const satisfies ReadonlyArray<keyof ProtectionRules>;

/**
 * What an unprotected branch looks like in update terms: GitHub's update insists on
 * these four rules being present, `null`/false meaning "not enabled".
 */
const UNPROTECTED: ProtectionRules = {
  required_status_checks: null,
  enforce_admins: false,
  required_pull_request_reviews: null,
  restrictions: null,
};

export type RuleChanges = Record<string, { before: unknown; after: unknown }>;

const actors = (raw: RawActors | undefined): ActorList | undefined =>
  raw
    ? {
        users: (raw.users ?? []).map((u) => u.login ?? ""),
        teams: (raw.teams ?? []).map((t) => t.slug ?? ""),
        apps: (raw.apps ?? []).map((a) => a.slug ?? ""),
      }
    : undefined;

type RawActors = NonNullable<RawBranchProtection["restrictions"]>;

/** The rules GitHub reported, in the shape an update accepts (nothing is dropped). */
export function toRules(raw: RawBranchProtection): ProtectionRules {
  const checks = raw.required_status_checks;
  const reviews = raw.required_pull_request_reviews;
  const rules: ProtectionRules = {
    required_status_checks: checks
      ? {
          strict: checks.strict ?? false,
          contexts: checks.contexts ?? [],
          ...(checks.checks?.length
            ? {
                checks: checks.checks.map((c) => ({
                  context: c.context,
                  ...(c.app_id != null ? { app_id: c.app_id } : {}),
                })),
              }
            : {}),
        }
      : null,
    enforce_admins: raw.enforce_admins?.enabled ?? false,
    required_pull_request_reviews: reviews
      ? {
          dismissal_restrictions: actors(reviews.dismissal_restrictions),
          dismiss_stale_reviews: reviews.dismiss_stale_reviews,
          require_code_owner_reviews: reviews.require_code_owner_reviews,
          required_approving_review_count: reviews.required_approving_review_count,
          require_last_push_approval: reviews.require_last_push_approval,
          bypass_pull_request_allowances: actors(reviews.bypass_pull_request_allowances),
        }
      : null,
    restrictions: raw.restrictions
      ? {
          users: (raw.restrictions.users ?? []).map((u) => u.login ?? ""),
          teams: (raw.restrictions.teams ?? []).map((t) => t.slug ?? ""),
          apps: (raw.restrictions.apps ?? []).map((a) => a.slug ?? ""),
        }
      : null,
    required_linear_history: raw.required_linear_history?.enabled,
    allow_force_pushes: raw.allow_force_pushes?.enabled,
    allow_deletions: raw.allow_deletions?.enabled,
    block_creations: raw.block_creations?.enabled,
    required_conversation_resolution: raw.required_conversation_resolution?.enabled,
    lock_branch: raw.lock_branch?.enabled,
    allow_fork_syncing: raw.allow_fork_syncing?.enabled,
  };
  return stripUndefined(rules) as ProtectionRules;
}

/** Drops `undefined` members recursively (JSON.stringify semantics) so rules compare and serialise cleanly. */
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, stripUndefined(v)])
    );
  }
  return value;
}

/** JSON with sorted keys, so two equal rule objects compare equal whatever their key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/**
 * Rules after applying `given` to `current`: an omitted rule keeps its current
 * value, `null` disables it, a value replaces it. Pull request review settings
 * are merged field by field, so naming one of them leaves the others as they are.
 * A partial update therefore never silently loosens protection that was not mentioned.
 */
export function mergeRules(current: ProtectionRules, given: ProtectionRules): ProtectionRules {
  const next: Record<string, unknown> = {};
  for (const key of RULE_KEYS) {
    let value: unknown = given[key] !== undefined ? given[key] : current[key];
    if (
      key === "required_pull_request_reviews" &&
      given[key] &&
      current[key] &&
      typeof given[key] === "object"
    ) {
      value = { ...current[key], ...given[key] };
    }
    if (value !== undefined) next[key] = value;
  }
  return next as ProtectionRules;
}

export function diffRules(before: ProtectionRules, after: ProtectionRules): RuleChanges {
  const changes: RuleChanges = {};
  for (const key of RULE_KEYS) {
    if (canonical(before[key]) !== canonical(after[key])) {
      changes[key] = { before: before[key], after: after[key] };
    }
  }
  return changes;
}

export type ProtectionState = { protected: true; rules: ProtectionRules } | { protected: false };

/**
 * Branch protection of one repository.
 *
 * Expected GitHub refusals come back as typed failures: PLAN_REQUIRED (branch
 * protection on a private repository of a free plan), NOT_FOUND (no such
 * branch), FORBIDDEN, VALIDATION_FAILED. Updates are merged onto the current
 * rules; updates and removals support a dry run.
 */
export class BranchProtectionService {
  constructor(private readonly repo: GitHubBranchProtectionRepository) {}

  /** The branch's rules; an unprotected branch is `{protected: false}`, not an error. */
  async getProtection(branch: string): Promise<Attempt<ProtectionState>> {
    return attempt(() => this.read(branch));
  }

  /**
   * Applies `given` on top of the current rules. With `dryRun` nothing is sent:
   * `changes` is what a real call would change. Without it, `rules` are the
   * rules GitHub reports afterwards.
   */
  async updateProtection(
    branch: string,
    given: ProtectionRules,
    options: { dryRun?: boolean } = {}
  ): Promise<
    Attempt<{ applied: boolean; dryRun: boolean; changes: RuleChanges; rules: ProtectionRules }>
  > {
    return attempt(async () => {
      const state = await this.read(branch);
      const current = state.protected ? state.rules : UNPROTECTED;
      const next = mergeRules(current, given);
      const changes = diffRules(current, next);
      if (options.dryRun) return { applied: false, dryRun: true, changes, rules: next };
      const after = await this.repo.updateProtection(branch, next as Record<string, unknown>);
      return { applied: true, dryRun: false, changes, rules: toRules(after) };
    });
  }

  /**
   * Removes all protection of the branch and reports the rules that were removed;
   * `dryRun` only reports them. A branch without protection is NOT_PROTECTED.
   */
  async deleteProtection(
    branch: string,
    options: { dryRun?: boolean } = {}
  ): Promise<Attempt<{ deleted: boolean; dryRun: boolean; rules: ProtectionRules }>> {
    const read = await attempt(() => this.read(branch));
    if (!read.ok) return read;
    const state = read.value;
    if (!state.protected) {
      return {
        ok: false,
        code: "NOT_PROTECTED",
        message: `Branch '${branch}' has no protection to remove.`,
      };
    }
    if (options.dryRun) {
      return { ok: true, value: { deleted: false, dryRun: true, rules: state.rules } };
    }
    const removed = await attempt(() => this.repo.deleteProtection(branch));
    if (!removed.ok) return removed;
    return { ok: true, value: { deleted: true, dryRun: false, rules: state.rules } };
  }

  async listBranchesPage(
    data: { protectedOnly?: boolean; limit?: number; cursor?: string } = {}
  ): Promise<ListResult<BranchInfo>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 30;
      const page = restPageFromCursor(data.cursor);
      const result = await this.repo.listBranchesPage({
        protectedOnly: data.protectedOnly,
        page,
        perPage,
      });
      return listFromRestPage(result.items, { page, perPage, hasNext: result.hasNext });
    });
  }

  private async read(branch: string): Promise<ProtectionState> {
    try {
      return { protected: true, rules: toRules(await this.repo.getProtection(branch)) };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal?.code === "NOT_FOUND" && /not protected/i.test(refusal.message)) {
        return { protected: false };
      }
      throw error;
    }
  }
}
