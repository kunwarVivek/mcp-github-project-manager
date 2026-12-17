import type { ListResult } from "../../domain/contract";
import type { RepoAllowList } from "../../domain/repo-ref";
import { allowedProjectOwners, PROJECT_NOT_ALLOWED_CODE } from "../../domain/repo-ref";
import { REPO_ALLOWLIST_SETTING } from "./RepoNotAllowedError";

/** A call addressed a project (or a project owner) outside the owners the server allows. */
export class ProjectNotAllowedError extends Error {
  readonly code = PROJECT_NOT_ALLOWED_CODE;
  readonly hint: string;
  constructor(
    /** The project node id, when the call named one. */
    readonly projectId: string | undefined,
    /** The owner login the project (or the call) resolved to. */
    readonly owner: string,
    readonly allowedOwners: readonly string[]
  ) {
    const subject =
      projectId === undefined ? `Owner ${owner}` : `Project ${projectId} (owner ${owner})`;
    super(`${subject} is not allowed. Allowed owners: ${allowedOwners.join(", ")}.`);
    this.hint = `Add '${owner}/*' to ${REPO_ALLOWLIST_SETTING} in the server environment and restart the server to allow its projects.`;
    this.name = "ProjectNotAllowedError";
  }
}

export interface ProjectScopeDeps {
  /** Owner login of a project node id; undefined when the id is not a project. */
  lookupOwner: (projectId: string) => Promise<string | undefined>;
  configuredOwner: () => string;
  allowList: () => RepoAllowList;
}

/** GraphQL document resolving a project's owner login. */
export const PROJECT_OWNER_QUERY = `query ProjectOwner($id: ID!) {
  node(id: $id) {
    ... on ProjectV2 { owner { ... on User { login } ... on Organization { login } } }
  }
}`;

/** Reads a project's owner login through any GraphQL runner. */
export function projectOwnerLookup(
  graphql: <T>(query: string, variables: Record<string, unknown>) => Promise<T>
): ProjectScopeDeps["lookupOwner"] {
  return async (id) => {
    const response = await graphql<{ node: { owner?: { login?: string } } | null }>(
      PROJECT_OWNER_QUERY,
      { id }
    );
    return response.node?.owner?.login;
  };
}

/**
 * Fences which projects a caller may address: a project must be owned by GITHUB_OWNER or by an
 * owner named in GITHUB_REPO_ALLOWLIST. A project's owner never changes, so each node id is
 * resolved once per process (a failed lookup is not cached). An id that is not a project, or that
 * GitHub does not know, is not judged here: the executor answers it (NOT_FOUND).
 */
export class ProjectScopeGuard {
  private readonly owners = new Map<string, Promise<string | undefined>>();

  constructor(private readonly deps: ProjectScopeDeps) {}

  allowedOwners(): string[] {
    return allowedProjectOwners(this.deps.configuredOwner(), this.deps.allowList());
  }

  /** @throws ProjectNotAllowedError when the project belongs to a foreign owner */
  async assertProject(projectId: string): Promise<void> {
    const owner = await this.ownerOf(projectId);
    if (owner !== undefined) this.assertOwner(owner, projectId);
  }

  /** @throws ProjectNotAllowedError when `owner` is not an allowed owner */
  assertOwner(owner: string, projectId?: string): void {
    const allowed = this.allowedOwners();
    const key = owner.toLowerCase();
    if (!allowed.some((entry) => entry.toLowerCase() === key)) {
      throw new ProjectNotAllowedError(projectId, owner, allowed);
    }
  }

  async isProjectAllowed(projectId: string): Promise<boolean> {
    try {
      await this.assertProject(projectId);
      return true;
    } catch (error) {
      if (error instanceof ProjectNotAllowedError) return false;
      throw error;
    }
  }

  /**
   * The projects of a page the caller may address. Something removed marks the page `truncated`
   * (the contract's "something was cut") and drops `total`, which counted projects the caller may
   * not see.
   */
  async filterProjects<T extends { id: string }>(page: ListResult<T>): Promise<ListResult<T>> {
    const allowed = await Promise.all(page.items.map((p) => this.isProjectAllowed(p.id)));
    const items = page.items.filter((_, i) => allowed[i]);
    if (items.length === page.items.length) return page;
    const { total: _total, ...rest } = page;
    return { ...rest, items, truncated: true };
  }

  private ownerOf(projectId: string): Promise<string | undefined> {
    let owner = this.owners.get(projectId);
    if (owner === undefined) {
      // Bounded: a flood of distinct ids must not grow the process without limit.
      if (this.owners.size >= 1000) this.owners.clear();
      owner = this.deps.lookupOwner(projectId);
      this.owners.set(projectId, owner);
      owner.catch(() => this.owners.delete(projectId));
    }
    return owner;
  }
}
