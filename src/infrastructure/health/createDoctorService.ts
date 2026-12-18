/**
 * Wires {@link DoctorService} to the real probes: the health check, a scope
 * inspection through the factory's own Octokit (no raw token needed), the
 * project field listing, the agent registry branch and the server config.
 */

import { existsSync } from "node:fs";
import { access, constants, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  A2A_PROJECT_ID,
  AUDIT_LOG_ENABLED,
  AUDIT_LOG_PATH,
  CACHE_DIRECTORY,
  EVENTS_ALLOW_UNAUTHENTICATED,
  GITHUB_OWNER,
  GITHUB_REPO,
  getRepoAllowList,
  getSecret,
  HTTP_HOST,
  MCP_DENY_ACTIONS,
  MCP_READ_ONLY,
  OAUTH_ISSUER,
  PROJECT_ID,
  RATE_LIMIT_FLOOR,
  SSE_ENABLED,
  WEBHOOK_ALLOW_UNSIGNED,
  WEBHOOK_SECRET,
} from "../../env";
import { AIServiceFactory } from "../../services/ai/AIServiceFactory";
import { probeAllClis, rolesSelecting } from "../../services/ai/CliProbe";
import {
  type DoctorConfig,
  type DoctorDeps,
  type DoctorScopeInspection,
  DoctorService,
  type DoctorStorageProbe,
} from "../../services/ops/DoctorService";
import { AgentStore } from "../agent/AgentStore";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import {
  ProjectNotAllowedError,
  ProjectScopeGuard,
  projectOwnerLookup,
} from "../github/ProjectScopeGuard";
import { projectFieldUnionSelection } from "../github/project-field-fragments";
import type { HealthService } from "./HealthService";

function repoAllowListFromEnv(): DoctorConfig["repoAllowList"] {
  try {
    return { entries: getRepoAllowList() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The event system runs when SSE is on or a webhook secret is set (mirrors index.ts startup). */
export function doctorConfigFromEnv(): DoctorConfig {
  return {
    eventsEnabled: SSE_ENABLED || WEBHOOK_SECRET !== "",
    eventsAuthConfigured: Boolean(getSecret("EVENTS_AUTH_TOKEN")) || OAUTH_ISSUER !== "",
    eventsAllowUnauthenticated: EVENTS_ALLOW_UNAUTHENTICATED,
    webhookSecretConfigured: WEBHOOK_SECRET !== "",
    webhookAllowUnsigned: WEBHOOK_ALLOW_UNSIGNED,
    webhookHost: HTTP_HOST,
    auditEnabled: AUDIT_LOG_ENABLED,
    readOnly: MCP_READ_ONLY,
    denyActions: MCP_DENY_ACTIONS.split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
    rateLimitFloor: RATE_LIMIT_FLOOR,
    inContainer: existsSync("/.dockerenv") || process.env.container !== undefined,
    repo: { owner: GITHUB_OWNER, repo: GITHUB_REPO },
    repoAllowList: repoAllowListFromEnv(),
  };
}

interface FieldNamesResponse {
  node: { fields: { nodes: Array<{ name?: string | null } | null> } } | null;
}

/**
 * Whether the server could write `path`, decided without creating anything (doctor writes
 * nothing): the directory itself when it exists, else its nearest existing ancestor, under which
 * the server creates the rest on its first write.
 */
async function probeDirectory(
  label: string,
  envVar: string,
  path: string
): Promise<DoctorStorageProbe> {
  try {
    let current = resolve(path);
    for (;;) {
      const found = await stat(current).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (found !== undefined) {
        if (!found.isDirectory()) throw new Error(`${current} exists and is not a directory`);
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    await access(current, constants.W_OK);
    return { label, envVar, path };
  } catch (error) {
    return { label, envVar, path, error: error instanceof Error ? error.message : String(error) };
  }
}

async function probeStorage(): Promise<DoctorStorageProbe[]> {
  const probes = [probeDirectory("event store", "CACHE_DIRECTORY", CACHE_DIRECTORY)];
  if (AUDIT_LOG_ENABLED) {
    probes.push(probeDirectory("audit log", "AUDIT_LOG_PATH", dirname(AUDIT_LOG_PATH)));
  }
  return Promise.all(probes);
}

async function inspectScopes(factory: GitHubRepositoryFactory): Promise<DoctorScopeInspection> {
  try {
    const response = await factory.getOctokit().request("GET /user");
    const header = response.headers["x-oauth-scopes"];
    if (header === undefined) return { status: "unknown" };
    return {
      status: "known",
      scopes: String(header)
        .split(",")
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0),
    };
  } catch (error) {
    const status =
      typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
    return { status: status === 401 ? "rejected" : "unreachable" };
  }
}

/** The project fence over the doctor's own GitHub connection: the owner's allow-list is read on every run. */
function projectFenceFor(
  factory: GitHubRepositoryFactory
): NonNullable<DoctorDeps["projectFence"]> {
  const guard = new ProjectScopeGuard({
    lookupOwner: projectOwnerLookup((query, vars) => factory.graphql(query, vars)),
    configuredOwner: () => GITHUB_OWNER,
    allowList: getRepoAllowList,
  });
  return async (projectId) => {
    try {
      await guard.assertProject(projectId);
      return { allowed: true, owner: "", allowedOwners: guard.allowedOwners() };
    } catch (error) {
      if (error instanceof ProjectNotAllowedError) {
        return { allowed: false, owner: error.owner, allowedOwners: error.allowedOwners };
      }
      throw error;
    }
  };
}

/** The operator-set project ids the fence judges. */
function configuredProjects(): { setting: string; projectId: string }[] {
  return [
    { setting: "PROJECT_ID", projectId: PROJECT_ID },
    { setting: "A2A_PROJECT_ID", projectId: A2A_PROJECT_ID },
  ].filter((p) => p.projectId !== "");
}

export function createDoctorService(
  health: Pick<HealthService, "check">,
  factory: GitHubRepositoryFactory | undefined
): DoctorService {
  return new DoctorService({
    health: () => health.check(),
    config: doctorConfigFromEnv,
    storage: probeStorage,
    aiClis: async () =>
      (await probeAllClis()).map((cli) => ({
        ...cli,
        selectedRoles: rolesSelecting(cli.provider),
      })),
    aiSampling: () => AIServiceFactory.getInstance().getSamplingStatus(),
    ...(factory
      ? {
          scopes: () => inspectScopes(factory),
          configuredProjects,
          projectFence: projectFenceFor(factory),
          registryExists: () => new AgentStore(factory).registryExists(),
          ownerProjects: async () => {
            const { projects, totalCount } = await factory
              .createProjectRepository()
              .findByOwner(factory.getConfig().owner);
            return {
              totalCount,
              projects: projects.map(({ number, title, id, url, closed }) => ({
                number,
                title,
                id,
                url,
                closed,
              })),
            };
          },
          projectFieldNames: async (projectId: string) => {
            const response = await factory.graphql<FieldNamesResponse>(
              `query($projectId: ID!) {
                node(id: $projectId) {
                  ... on ProjectV2 {
                    fields(first: 100) { nodes { __typename ${projectFieldUnionSelection({})} } }
                  }
                }
              }`,
              { projectId }
            );
            const nodes = response.node?.fields.nodes;
            if (!nodes) throw new Error(`Project ${projectId} not found or not accessible.`);
            return nodes.flatMap((node) => (node?.name ? [node.name] : []));
          },
        }
      : {}),
  });
}
