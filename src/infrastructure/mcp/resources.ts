import type { McpServer } from "@modelcontextprotocol/server";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  ProtocolError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { InsightRoleSchema } from "../../domain/insights/types";
import { GITHUB_OWNER, GITHUB_REPO } from "../../env";
import type { AIServiceFactory } from "../../services/ai/AIServiceFactory";
import type { InsightService } from "../../services/insights/InsightService";
import type { ProjectManagementService } from "../../services/ProjectManagementService";
import type { AgentStore } from "../agent/AgentStore";
import { GitHubAuthUnavailableError } from "../github/auth/GitHubAuth";
import { resolveGitHubAuth } from "../github/auth/resolveGitHubAuth";
import type { ILogger } from "../logger/index";
import { getProjectScopeGuard } from "../tools/compound/shared/runtime";
import type { ToolPreset } from "../tools/compound/tool-presets";
import type { ToolRegistry } from "../tools/ToolRegistry";
import { sortedPublicTools } from "./register-tools";
import {
  assertCanReadAgent,
  assertPresetAllowsResource,
  type ResourceAccessDeps,
  visibleAgents,
} from "./resource-access";

/** v2 SDK: `McpError` is `ProtocolError`; error codes are plain numeric constants. */
const McpError = ProtocolError;
const ErrorCode = { InternalError: INTERNAL_ERROR } as const;

/** Dependencies the resource read callbacks need. */
export interface RegisterResourcesDeps {
  service: ProjectManagementService;
  toolRegistry: ToolRegistry;
  agentStore: AgentStore;
  aiFactory: AIServiceFactory;
  logger: ILogger;
  serverVersion: string;
  /** The preset this connection lists tools for; absent = the process default (`MCP_TOOL_PRESET`). */
  toolPreset?: ToolPreset;
  /** Registered owner of an agent; defaults to `agentStore`. Remote reads only. */
  agentOwner?: ResourceAccessDeps["agentOwner"];
  /** Remote principals that may read any agent; defaults to `REMOTE_ORCHESTRATOR_PRINCIPALS`. */
  orchestratorPrincipals?: ResourceAccessDeps["orchestratorPrincipals"];
  /** The role digest resource; absent = not registered. */
  attention?: {
    insights: Pick<InsightService, "list">;
    /** The project to digest (`PROJECT_ID`); empty = not configured. */
    projectId: string;
  };
}

function jsonResource(uri: URL, data: unknown) {
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(data),
      },
    ],
  };
}

/**
 * How the server currently authenticates to GitHub: mode and source only, never
 * any token material. `configured: false` when no credential is available.
 */
function describeGitHubAuth():
  | { configured: true; mode: string; source: string }
  | { configured: false } {
  try {
    const { mode, source } = resolveGitHubAuth();
    return { configured: true, mode, source };
  } catch (error) {
    if (error instanceof GitHubAuthUnavailableError) return { configured: false };
    throw error;
  }
}

/**
 * A worker's digest is about one agent, so the bare worker resource carries no insights:
 * listing every agent's CI failures and budgets to any worker would leak the fleet.
 */
function bareWorkerDigest(uri: URL): { role: "worker"; items: []; hint: string } {
  return {
    role: "worker",
    items: [],
    hint: `A worker's attention digest is per agent: read github://attention/worker/{agentId} (for example ${uri.href}/<your-agent-id>).`,
  };
}

/** Registers `github://attention/{role}`: the role's attention digest for the configured project. */
function registerAttentionResource(
  server: McpServer,
  attention: NonNullable<RegisterResourcesDeps["attention"]>,
  logger: ILogger,
  access: ResourceAccessDeps
): void {
  server.registerResource(
    "attention",
    new ResourceTemplate("github://attention/{role}", {
      list: async () => ({
        resources: InsightRoleSchema.options.map((role) => ({
          uri: `github://attention/${role}`,
          name: `Attention: ${role}`,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      title: "Attention Digest",
      description:
        "What needs a role's attention in the configured project (PROJECT_ID), ranked, with the next calls. Roles: exec, pm, em, orchestrator, reviewer; a worker reads github://attention/worker/{agentId}.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      logger.debug(`Resource read: ${uri.href}`);
      const role = InsightRoleSchema.safeParse(variables.role);
      if (!role.success) {
        throw new McpError(
          INVALID_PARAMS,
          `Unknown role "${String(variables.role)}". Use one of: ${InsightRoleSchema.options.join(", ")}.`
        );
      }
      assertPresetAllowsResource(access, "attention", role.data);
      if (!attention.projectId) {
        throw new McpError(
          ErrorCode.InternalError,
          "The attention digest needs PROJECT_ID (a GitHub Project node id) set on the server."
        );
      }
      if (role.data === "worker") return jsonResource(uri, bareWorkerDigest(uri));
      try {
        return jsonResource(
          uri,
          await attention.insights.list({ projectId: attention.projectId, role: role.data })
        );
      } catch (error) {
        logger.error(`Failed to read ${uri.href}`, error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to build the attention digest: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );
}

/** Registers `github://attention/worker/{agentId}`: only the insights that name that agent. */
function registerWorkerAttentionResource(
  server: McpServer,
  attention: NonNullable<RegisterResourcesDeps["attention"]>,
  logger: ILogger,
  access: ResourceAccessDeps
): void {
  server.registerResource(
    "attention-worker",
    new ResourceTemplate("github://attention/worker/{agentId}", { list: undefined }),
    {
      title: "Worker Attention Digest",
      description:
        "What needs one worker agent's attention (its claims, PRs and budget) in the configured project (PROJECT_ID), ranked, with the next calls. Insights about other agents are never included.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      logger.debug(`Resource read: ${uri.href}`);
      const agentId = Array.isArray(variables.agentId) ? variables.agentId[0] : variables.agentId;
      if (!agentId) {
        throw new McpError(INVALID_PARAMS, "A worker digest needs an agent id.");
      }
      assertPresetAllowsResource(access, "attention-worker", "worker");
      await assertCanReadAgent(access, agentId);
      if (!attention.projectId) {
        throw new McpError(
          ErrorCode.InternalError,
          "The attention digest needs PROJECT_ID (a GitHub Project node id) set on the server."
        );
      }
      try {
        return jsonResource(
          uri,
          await attention.insights.list({
            projectId: attention.projectId,
            role: "worker",
            agentId,
          })
        );
      } catch (error) {
        logger.error(`Failed to read ${uri.href}`, error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to build the attention digest: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );
}

/**
 * Registers the six `github://…` MCP resources, plus the attention digests when
 * `deps.attention` is given.
 *
 * Resources are read-only, addressable state snapshots — unlike tools, a
 * client lists and reads them directly for "what's the current state"
 * queries instead of shaping a tool call. Read failures are logged and
 * re-thrown as a McpError so the client sees a clean message instead of a
 * raw stack trace.
 */
export function registerResources(server: McpServer, deps: RegisterResourcesDeps): void {
  const { service, toolRegistry, agentStore, aiFactory, logger, serverVersion } = deps;
  const access: ResourceAccessDeps = {
    toolPreset: deps.toolPreset,
    orchestratorPrincipals: deps.orchestratorPrincipals,
    agentOwner:
      deps.agentOwner ??
      (async (agentId) => {
        const agent = await agentStore.getAgent(agentId);
        return agent ? { found: true, ownerPrincipal: agent.ownerPrincipal } : { found: false };
      }),
  };
  if (deps.attention) {
    registerAttentionResource(server, deps.attention, logger, access);
    registerWorkerAttentionResource(server, deps.attention, logger, access);
  }

  server.registerResource(
    "config",
    "github://config",
    {
      title: "Server Configuration",
      description: "Target repository, GitHub auth mode, and AI provider availability.",
      mimeType: "application/json",
    },
    async (uri) => {
      logger.debug(`Resource read: ${uri.href}`);
      try {
        const ai = aiFactory.validateConfiguration();
        return jsonResource(uri, {
          owner: GITHUB_OWNER,
          repo: GITHUB_REPO,
          auth: describeGitHubAuth(),
          serverVersion,
          ai: {
            available: ai.hasAnyProvider,
            providers: ai.available,
            availableModels: ai.availableModels,
            missing: ai.missing,
          },
        });
      } catch (error) {
        logger.error("Failed to read github://config resource", error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to read server configuration: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerResource(
    "projects",
    "github://projects",
    {
      title: "Active Projects",
      description: "Active GitHub Projects (v2) for the configured repository.",
      mimeType: "application/json",
    },
    async (uri) => {
      logger.debug(`Resource read: ${uri.href}`);
      assertPresetAllowsResource(access, "projects");
      try {
        const listed = await service.projects.listProjects();
        // Projects of a foreign owner are outside the fence (GITHUB_REPO_ALLOWLIST).
        const guard = getProjectScopeGuard();
        const allowed = await Promise.all(listed.map((p) => guard.isProjectAllowed(p.id)));
        const items = listed.filter((_, i) => allowed[i]);
        // Same marker as the list tool (`truncated`), plus how many were fenced out: never their ids.
        const omitted = listed.length - items.length;
        return jsonResource(uri, {
          items,
          truncated: omitted > 0,
          ...(omitted > 0 ? { omittedOutsideFence: omitted } : {}),
        });
      } catch (error) {
        logger.error("Failed to read github://projects resource", error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to list projects: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerResource(
    "current-sprint",
    "github://sprints/current",
    {
      title: "Current Sprint",
      description: "The currently active sprint, or null when none is active.",
      mimeType: "application/json",
    },
    async (uri) => {
      logger.debug(`Resource read: ${uri.href}`);
      assertPresetAllowsResource(access, "current-sprint");
      try {
        const sprint = await service.sprints.getCurrentSprint();
        return jsonResource(uri, sprint);
      } catch (error) {
        logger.error("Failed to read github://sprints/current resource", error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to read current sprint: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerResource(
    "milestones",
    "github://milestones",
    {
      title: "Open Milestones",
      description: "Open milestones for the configured repository.",
      mimeType: "application/json",
    },
    async (uri) => {
      logger.debug(`Resource read: ${uri.href}`);
      assertPresetAllowsResource(access, "milestones");
      try {
        const milestones = await service.milestones.listMilestones("open", "due_on", "asc");
        return jsonResource(uri, milestones);
      } catch (error) {
        logger.error("Failed to read github://milestones resource", error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to list milestones: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerResource(
    "agents",
    "github://agents",
    {
      title: "Registered Agents",
      description: "Agents registered in the orchestration swarm registry.",
      mimeType: "application/json",
    },
    async (uri) => {
      logger.debug(`Resource read: ${uri.href}`);
      assertPresetAllowsResource(access, "agents");
      try {
        const agents = await agentStore.listAgents();
        return jsonResource(uri, visibleAgents(access, agents));
      } catch (error) {
        logger.error("Failed to read github://agents resource", error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to list agents: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerResource(
    "tools",
    "github://tools",
    {
      title: "Tool Catalog",
      description: "Catalog of registered MCP tools, keyed by name.",
      mimeType: "application/json",
    },
    async (uri) => {
      logger.debug(`Resource read: ${uri.href}`);
      try {
        const tools = sortedPublicTools(toolRegistry.getToolsForMCP(deps.toolPreset)).map(
          (tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            annotations: tool.annotations,
          })
        );
        return jsonResource(uri, { count: tools.length, tools });
      } catch (error) {
        logger.error("Failed to read github://tools resource", error);
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to read tool catalog: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );
}
