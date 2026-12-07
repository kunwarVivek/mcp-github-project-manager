import { isRepoAllowed, parseRepoRef, type RepoAllowList } from "../../domain/repo-ref";
import { GITHUB_OWNER, GITHUB_REPO, getRepoAllowList } from "../../env";

/** The repositories a webhook may speak for: the configured repo plus GITHUB_REPO_ALLOWLIST. */
export function defaultWebhookAllowList(): RepoAllowList {
  return [`${GITHUB_OWNER}/${GITHUB_REPO}`, ...getRepoAllowList()];
}

export type WebhookScopeVerdict =
  | { allowed: true }
  | { allowed: false; reason: "repository_not_allowed"; subject: string };

/**
 * Decides whether a signed delivery belongs to this deployment.
 *
 * - A payload naming a repository (`repository.full_name`) must be allowed.
 * - Organization-level events name no repository (`projects_v2*`): the owning login
 *   (`organization.login`, or `projects_v2.owner.login`) must be an owner the allow-list
 *   covers (any entry of that owner).
 * - A payload that names neither cannot be attributed; it is accepted, because the HMAC
 *   already authenticated the sender and nothing downstream acts on an unattributed event
 *   without resolving its repository (and its allow-list check) first.
 *
 * The signature authenticates the sender; this decides relevance. Dropped deliveries are
 * acknowledged (200) so GitHub does not retry or disable the hook.
 */
export function webhookScopeOf(payload: unknown, allowList: RepoAllowList): WebhookScopeVerdict {
  const p = (payload ?? {}) as {
    repository?: { full_name?: unknown };
    organization?: { login?: unknown };
    projects_v2?: { owner?: { login?: unknown } };
  };

  const fullName = typeof p.repository?.full_name === "string" ? p.repository.full_name : undefined;
  if (fullName !== undefined) {
    const ref = parseRepoRef(fullName);
    return ref && isRepoAllowed(allowList, ref)
      ? { allowed: true }
      : { allowed: false, reason: "repository_not_allowed", subject: fullName };
  }

  const owner =
    typeof p.organization?.login === "string"
      ? p.organization.login
      : typeof p.projects_v2?.owner?.login === "string"
        ? p.projects_v2.owner.login
        : undefined;
  if (owner !== undefined) {
    const lower = owner.toLowerCase();
    const covered = allowList.some((entry) => entry.split("/")[0]?.toLowerCase() === lower);
    return covered
      ? { allowed: true }
      : { allowed: false, reason: "repository_not_allowed", subject: owner };
  }
  return { allowed: true };
}
