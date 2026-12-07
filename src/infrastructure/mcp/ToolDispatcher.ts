import { randomUUID } from "node:crypto";
import { type CallToolResult, METHOD_NOT_FOUND, ProtocolError } from "@modelcontextprotocol/server";
import { ProjectRequiredError } from "../../domain/errors";
import { MCPContentType } from "../../domain/mcp-types";
import { type ActionPolicy, actionDenialReason, DEFAULT_ACTION_POLICY } from "../../domain/policy";
import { ResourceType } from "../../domain/resource-types";
import {
  GITHUB_OWNER,
  GITHUB_REPO,
  getRemoteOrchestratorPrincipals,
  getRepoAllowList,
  MCP_DENY_ACTIONS,
  MCP_READ_ONLY,
} from "../../env";
import {
  type AgentBudgetService,
  type BudgetDebitFailure,
  BudgetExhaustedError,
} from "../../services/agent/AgentBudgetService";
import { PRDStoreError } from "../../services/ai/context/PRDStore";
import { AIServiceError } from "../../services/ai/context/response-meta";
import { classifyActionEffect, parseActionPolicy } from "../../services/ops/action-policy";
import { resolveProjectId } from "../../services/project/default-project";
import { DOMAIN_EVENT_KINDS, publishDomainEvent } from "../events/DomainEventPublisher";
import { RepoNotAllowedError } from "../github/GitHubRepositoryFactory";
import { getLastRateLimitReading, type RateLimitReading } from "../github/RateLimitManager";
import type { ILogger } from "../logger/index";
import { traceContext } from "../observability/CorrelationContext";
import type { MutationAuditLog } from "../observability/MutationAuditLog";
import { withSpan } from "../observability/otel";
import { isAiSpendingTool } from "../tools/ai-spending-tools";
import { TOOL_SCHEMA_VERSIONS } from "../tools/compound/schema-version";
import { ToolResultFormatter } from "../tools/ToolResultFormatter";
import { ToolTelemetry } from "../tools/ToolTelemetry";
import { type ToolDefinition, ToolValidator } from "../tools/ToolValidator";
import { withBudgetDebitFailure } from "./budget-debit-meta";
import { currentPrincipal } from "./caller-context";
import type { TraceParent } from "./traceparent";

/** Error code reported when a hard-stop agent budget refuses an AI tool call. */
export const BUDGET_EXHAUSTED_CODE = "BudgetExhausted";

/** Error code reported when the permission policy refuses a call. */
export const POLICY_DENIED_CODE = "PolicyDenied";

/** Argument keys that identify the target of a mutation, most specific first. */
const TARGET_KEYS = [
  "issueNumber",
  "issueId",
  "pullNumber",
  "prNumber",
  "milestoneId",
  "sprintId",
  "itemId",
  "fieldId",
  "viewId",
  "projectId",
  "agentId",
  "taskId",
  "releaseId",
  "branch",
  "name",
] as const;

type ArgBag = Record<string, unknown>;

function asArgs(args: unknown): ArgBag {
  return args !== null && typeof args === "object" ? (args as ArgBag) : {};
}

function actionOf(args: unknown): string {
  const action = asArgs(args).action;
  return typeof action === "string" ? action : "call";
}

/**
 * The stable `code` of an `ActionOutcome` that reports failure (`{ok: false,
 * code}`), else undefined. Such a result is an error to the caller even though
 * the executor returned instead of throwing.
 */
function failureCodeOf(result: unknown): string | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const { ok, code } = result as { ok?: unknown; code?: unknown };
  return ok === false && typeof code === "string" ? code : undefined;
}

/**
 * Whether a call changes state: false for read-only annotated tools and for
 * read-only actions of action-based (compound) tools.
 */
export function isMutatingCall(
  tool: Pick<ToolDefinition<unknown>, "annotations">,
  args: unknown
): boolean {
  const action = asArgs(args).action;
  return classifyActionEffect(tool, typeof action === "string" ? action : undefined) !== "read";
}

/** `_meta.rateLimit` of a response: the latest reading plus what this call cost, when known. */
function rateLimitMeta(
  before: RateLimitReading | undefined,
  after: RateLimitReading | undefined
): Record<string, unknown> | undefined {
  if (!after) return undefined;
  const cost =
    before &&
    before.resource === after.resource &&
    before.resetAt === after.resetAt &&
    before.remaining > after.remaining
      ? before.remaining - after.remaining
      : undefined;
  return {
    resource: after.resource,
    remaining: after.remaining,
    ...(after.limit !== undefined ? { limit: after.limit } : {}),
    resetAt: after.resetAt,
    ...(cost !== undefined ? { cost } : {}),
  };
}

/** `key:value` of the first identifying argument, or the tool name as fallback. */
function targetOf(toolName: string, args: unknown): string {
  const bag = asArgs(args);
  const repo =
    typeof bag.owner === "string" && typeof bag.repo === "string" ? `${bag.owner}/${bag.repo}` : "";
  for (const key of TARGET_KEYS) {
    const value = bag[key];
    if (typeof value === "string" || typeof value === "number") {
      return `${key}:${repo ? `${repo}#` : ""}${value}`;
    }
  }
  return repo ? `repo:${repo}` : toolName;
}

/** Resource family a tool's mutation belongs to; drives cache invalidation of the event. */
function resourceTypeOfTool(toolName: string): ResourceType {
  if (toolName.includes("milestone")) return ResourceType.MILESTONE;
  if (toolName.includes("sprint")) return ResourceType.SPRINT;
  if (toolName.includes("project")) return ResourceType.PROJECT;
  return ResourceType.ISSUE;
}

function agentIdOf(args: unknown): string | undefined {
  const agentId = asArgs(args).agentId;
  return typeof agentId === "string" ? agentId : undefined;
}

export interface ToolDispatcherDeps {
  registry: {
    getTool<T>(name: string): ToolDefinition<T> | undefined;
    execute(toolName: string, args: unknown): Promise<unknown>;
  };
  /** Resolved lazily: only agent calls ever touch the budget registry. */
  budget: () => Pick<AgentBudgetService, "assertCanSpend" | "debitMeteredWithRetry">;
  audit: MutationAuditLog;
  logger: ILogger;
  /** Permission policy; defaults to `MCP_READ_ONLY` / `MCP_DENY_ACTIONS`. Read on every call. */
  policy?: () => ActionPolicy;
  /** Latest GitHub quota reading; defaults to the one RateLimitManager records. */
  rateLimit?: () => RateLimitReading | undefined;
  /** Login of the authenticated token, recorded as audit actor when no agent id is given. */
  tokenIdentity?: () => string | undefined;
  /**
   * Registered owner of an agent: `found: false` when no such agent exists,
   * `ownerPrincipal` undefined when it was registered over stdio. Consulted only
   * for remote calls; defaults to the agent registry of the DI container.
   */
  agentOwner?: (agentId: string) => Promise<{ found: boolean; ownerPrincipal?: string }>;
  /** Remote principals allowed to act as any agent; defaults to `REMOTE_ORCHESTRATOR_PRINCIPALS`. Read on every call. */
  orchestratorPrincipals?: () => readonly string[];
}

/** Argument keys that name an agent the call acts as or on behalf of. */
const AGENT_ID_KEYS = ["agentId", "reviewerId", "parentAgentId"] as const;

/** Every agent id a call names (single ids and the `agentIds` list), each once. */
function agentIdsOf(args: unknown): string[] {
  const bag = asArgs(args);
  const ids = new Set<string>();
  for (const key of AGENT_ID_KEYS) {
    const value = bag[key];
    if (typeof value === "string" && value.length > 0) ids.add(value);
  }
  if (Array.isArray(bag.agentIds)) {
    for (const value of bag.agentIds) {
      if (typeof value === "string" && value.length > 0) ids.add(value);
    }
  }
  return [...ids];
}

/** Resolves agent ownership from the DI registry; imported lazily so the dispatcher stays free of the container graph. */
async function registryAgentOwner(
  agentId: string
): Promise<{ found: boolean; ownerPrincipal?: string }> {
  const { container } = await import("../../container");
  const agent = await container
    .resolve<{ getAgent(id: string): Promise<{ ownerPrincipal?: string } | undefined> }>(
      "AgentStore"
    )
    .getAgent(agentId);
  return agent ? { found: true, ownerPrincipal: agent.ownerPrincipal } : { found: false };
}

/**
 * Runs one tool call end to end: argument validation, the budget gate for AI
 * tools, the audited execution inside a trace context and an OTel span, the
 * post-call budget debit and result shaping.
 *
 * Error contract: an unknown tool is a protocol fault and throws a
 * `ProtocolError`. Every other failure (invalid arguments, GitHub errors,
 * exhausted budget, executor errors) is returned as `{ isError: true }` so the
 * model can read it and recover.
 */
/**
 * Fills `projectId` from the server's default project (`PROJECT_ID`) for an action that takes one
 * and received none; with neither, fails `PROJECT_REQUIRED`. The one place this happens.
 */
function withDefaultProject(tool: ToolDefinition<unknown>, args: unknown): unknown {
  const action = actionOf(args);
  if (!tool.projectDefaulted?.has(action)) return args;
  const given = asArgs(args).projectId;
  if (typeof given === "string" && given !== "") return args;
  return { ...asArgs(args), projectId: resolveProjectId(undefined) };
}

export class ToolDispatcher {
  private readonly policy: () => ActionPolicy;

  constructor(private readonly deps: ToolDispatcherDeps) {
    // Resolved once: a malformed MCP_DENY_ACTIONS fails at startup, not on first call.
    const fromEnv = deps.policy ? undefined : parseActionPolicy(MCP_READ_ONLY, MCP_DENY_ACTIONS);
    this.policy = deps.policy ?? (() => fromEnv ?? DEFAULT_ACTION_POLICY);
  }

  async dispatch(
    toolName: string,
    args: unknown,
    trace?: { traceparent?: TraceParent }
  ): Promise<CallToolResult> {
    const tool = this.deps.registry.getTool<unknown>(toolName);
    if (!tool) {
      throw new ProtocolError(METHOD_NOT_FOUND, `Unknown tool: ${toolName}`);
    }

    const start = Date.now();
    const agentId = agentIdOf(args);
    const schemaVersion = Object.hasOwn(TOOL_SCHEMA_VERSIONS, toolName)
      ? TOOL_SCHEMA_VERSIONS[toolName]
      : undefined;
    const rateLimit = this.deps.rateLimit ?? getLastRateLimitReading;
    const rateBefore = rateLimit();
    // Every result, success or error, carries the tool's contract version and
    // the GitHub quota as of the last GitHub call.
    const stamp = (result: CallToolResult): CallToolResult => {
      const meta = rateLimitMeta(rateBefore, rateLimit());
      if (!schemaVersion && !meta) return result;
      return {
        ...result,
        _meta: {
          ...result._meta,
          ...(schemaVersion ? { schemaVersion } : {}),
          ...(meta ? { rateLimit: meta } : {}),
        },
      };
    };
    return withSpan(
      `tool.${toolName}`,
      {
        "tool.name": toolName,
        "tool.action": actionOf(args),
        ...(agentId ? { "agent.id": agentId } : {}),
        ...(trace?.traceparent ? { "mcp.traceparent": trace.traceparent.header } : {}),
      },
      async () => {
        try {
          return stamp(await this.run(toolName, tool, args, trace?.traceparent));
        } catch (error) {
          // A tool that is known but has no handler is still a protocol fault.
          if (error instanceof ProtocolError && error.code === METHOD_NOT_FOUND) {
            throw error;
          }
          ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
          this.deps.logger.error(`Tool execution error (${toolName}):`, error);
          return stamp(
            this.typedErrorResult(error) ??
              ToolResultFormatter.formatError(ToolValidator.handleToolError(error, toolName))
          );
        }
      }
    );
  }

  private async run(
    toolName: string,
    tool: ToolDefinition<unknown>,
    args: unknown,
    traceparent?: TraceParent
  ): Promise<CallToolResult> {
    const start = Date.now();
    const validatedArgs = ToolValidator.validate(
      toolName,
      withDefaultProject(tool, args),
      tool.schema
    );
    // Trace context lets AI middleware attribute server-side token spend to
    // the acting agent; `agentId` is present only on tools that declare one.
    const agentId = agentIdOf(validatedArgs);

    const denied =
      this.policyGate(toolName, tool, validatedArgs, agentId) ??
      (await this.principalGate(toolName, tool, validatedArgs));
    if (denied) {
      ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
      return denied;
    }

    if (agentId && isAiSpendingTool(toolName)) {
      const refused = await this.budgetGate(agentId);
      if (refused) {
        ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
        return refused;
      }
    }

    const usage = { tokens: 0 };
    const execute = () =>
      traceContext.run(
        {
          // A caller's W3C trace id, when sent, doubles as the correlation id.
          correlationId: traceparent?.traceId ?? randomUUID(),
          startTime: Date.now(),
          operation: toolName,
          agentId,
          usage,
        },
        () => this.deps.registry.execute(toolName, validatedArgs)
      );
    const result = isMutatingCall(tool, validatedArgs)
      ? await this.deps.audit.trackMutation(
          {
            tool: toolName,
            action: actionOf(validatedArgs),
            target: targetOf(toolName, validatedArgs),
            args: validatedArgs,
            actor: agentId ?? this.deps.tokenIdentity?.() ?? "token",
            principal: currentPrincipal(),
          },
          execute,
          // A refusal (`ok: false`) returns instead of throwing; it is still not a success.
          (outcome) => failureCodeOf(outcome)
        )
      : await execute();
    if (
      isMutatingCall(tool, validatedArgs) &&
      asArgs(validatedArgs).dryRun !== true &&
      failureCodeOf(result) === undefined
    ) {
      // Recommend-only stream: a publish failure never fails the tool call
      // (publishDomainEvent never rejects). Args and result stay out: secrets, size.
      // A refused mutation changed nothing, so it announces nothing.
      void publishDomainEvent({
        kind: DOMAIN_EVENT_KINDS.mutationCompleted,
        resourceType: resourceTypeOfTool(toolName),
        resourceId: targetOf(toolName, validatedArgs),
        subject: targetOf(toolName, validatedArgs),
        data: { tool: toolName, action: actionOf(validatedArgs) },
        metadata: { actor: agentId ?? this.deps.tokenIdentity?.() ?? "token" },
      });
    }
    ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, false);

    // Debit once per tool call, not per AI call: AgentStore is GitHub-backed,
    // so every debit is a read plus a compare-and-swap commit. The debit is
    // retried once; one that still cannot be written never fails the tool call
    // that already ran - it is parked in the unpaid-debit ledger, logged and
    // reported in `_meta`.
    let budgetWarningLine: string | undefined;
    let debitFailure: BudgetDebitFailure | undefined;
    if (agentId && usage.tokens > 0) {
      const outcome = await this.deps.budget().debitMeteredWithRetry(agentId, usage.tokens);
      if (outcome.ok) {
        if (outcome.status.isWarning) {
          budgetWarningLine = `⚠️ Agent budget at ${outcome.status.usagePercent.toFixed(1)}% — consider wrapping up.`;
        }
      } else {
        debitFailure = outcome.failure;
        this.deps.logger.error(
          `Failed to debit ${outcome.failure.tokens} tokens to agent ${outcome.failure.agentId} after a retry; held as an unpaid debit: ${outcome.failure.error}`
        );
      }
    }

    const formatted = ToolResultFormatter.formatSuccess(toolName, result, {
      contentType: MCPContentType.JSON,
    });

    // structuredContent is only meaningful against a declared outputSchema —
    // emitting it without one gives clients data they cannot validate.
    const structuredContent =
      tool.outputSchema && result !== null && typeof result === "object" && !Array.isArray(result)
        ? (JSON.parse(JSON.stringify(result)) as Record<string, unknown>)
        : undefined;

    const content: Array<{ type: "text"; text: string }> = [
      { type: "text", text: formatted.output.content ?? JSON.stringify(result) },
    ];
    if (budgetWarningLine) {
      content.push({ type: "text", text: budgetWarningLine });
    }

    // `{ok: false, code}` (response contract v2) is returned with isError and the
    // code in `_meta.error.code`; `ok: true` results are unchanged.
    const failureCode = failureCodeOf(result);
    const response: CallToolResult = {
      content,
      ...(structuredContent ? { structuredContent } : {}),
      ...(failureCode ? { isError: true, _meta: { error: { code: failureCode } } } : {}),
    };
    return debitFailure ? withBudgetDebitFailure(response, debitFailure) : response;
  }

  /**
   * Typed failures of the grounded AI and PRD-store services keep their string
   * code (`AI_UNAVAILABLE`, `AI_CALL_FAILED`, `PRD_NOT_FOUND`, ...) in
   * `_meta.error.code`, plus the AI response `meta` (always `degraded: true`),
   * so a caller branches on the code instead of parsing the message. A repository
   * outside GITHUB_REPO_ALLOWLIST is `REPO_NOT_ALLOWED` with the allowed list.
   */
  private typedErrorResult(error: unknown): CallToolResult | undefined {
    if (error instanceof AIServiceError) {
      return {
        content: [{ type: "text", text: error.message }],
        isError: true,
        _meta: { error: { code: error.code, meta: error.meta } },
      };
    }
    if (error instanceof RepoNotAllowedError) {
      return {
        content: [{ type: "text", text: error.message }],
        isError: true,
        _meta: {
          error: {
            code: error.code,
            repo: `${error.repo.owner}/${error.repo.repo}`,
            allowed: [`${GITHUB_OWNER}/${GITHUB_REPO}`, ...getRepoAllowList()],
          },
        },
      };
    }
    if (error instanceof ProjectRequiredError) {
      return {
        content: [{ type: "text", text: error.message }],
        isError: true,
        _meta: { error: { code: error.code, hint: error.hint } },
      };
    }
    if (error instanceof PRDStoreError) {
      return {
        content: [{ type: "text", text: error.message }],
        isError: true,
        _meta: { error: { code: error.code } },
      };
    }
    return undefined;
  }

  /**
   * Refuse a call the permission policy forbids (read-only mode or the action
   * deny-list). Returns the typed error result, or undefined to proceed. A
   * refused write is audited as an error so attempts stay visible.
   */
  private policyGate(
    toolName: string,
    tool: ToolDefinition<unknown>,
    args: unknown,
    agentId: string | undefined
  ): CallToolResult | undefined {
    const policy = this.policy();
    const action = actionOf(args);
    const effect = classifyActionEffect(tool, action === "call" ? undefined : action);
    const reason = actionDenialReason(policy, toolName, action, effect);
    if (reason === undefined) return undefined;

    const readOnly = policy.readOnly && effect !== "read";
    const rule = readOnly
      ? undefined
      : policy.deny.find((entry) => entry === `${toolName}.${action}` || entry === `${toolName}.*`);
    const howToChange = readOnly
      ? "Set MCP_READ_ONLY=false (or unset it) in the server environment and restart the server."
      : `Remove "${rule}" from MCP_DENY_ACTIONS in the server environment and restart the server.`;
    if (effect !== "read") {
      this.deps.audit.recordMutation({
        tool: toolName,
        action,
        target: targetOf(toolName, args),
        outcome: "error",
        durationMs: 0,
        args,
        actor: agentId ?? this.deps.tokenIdentity?.() ?? "token",
        principal: currentPrincipal(),
        error: `PolicyDenied: ${reason}`,
      });
    }
    return {
      content: [{ type: "text", text: `${reason}. ${howToChange}` }],
      isError: true,
      _meta: {
        error: {
          code: POLICY_DENIED_CODE,
          policy: readOnly ? "read-only" : "deny-list",
          ...(rule ? { rule } : {}),
          tool: toolName,
          action,
          effect,
          howToChange,
        },
      },
    };
  }

  /**
   * Remote (`/mcp`) calls act only as agents their principal registered, unless the
   * principal is listed in `REMOTE_ORCHESTRATOR_PRINCIPALS`. Every agent id the call
   * names (`agentId`, `reviewerId`, `parentAgentId`, `agentIds`) is checked against the
   * owner stored on the agent record; an agent registered over stdio has no owner and
   * is reachable only by an orchestrator principal. stdio calls carry no principal and
   * are not gated. Fails closed: when ownership cannot be read the call is refused.
   * A refused write is audited with the principal and the agent id.
   */
  private async principalGate(
    toolName: string,
    tool: ToolDefinition<unknown>,
    args: unknown
  ): Promise<CallToolResult | undefined> {
    const principal = currentPrincipal();
    if (principal === undefined) return undefined;
    const ids = agentIdsOf(args);
    if (ids.length === 0) return undefined;
    const orchestrators = (this.deps.orchestratorPrincipals ?? getRemoteOrchestratorPrincipals)();
    if (orchestrators.includes(principal)) return undefined;

    const lookup = this.deps.agentOwner ?? registryAgentOwner;
    let refusedId: string | undefined;
    let reason: string | undefined;
    for (const id of ids) {
      let owner: { found: boolean; ownerPrincipal?: string };
      try {
        owner = await lookup(id);
      } catch (error) {
        refusedId = id;
        reason = `Could not verify who owns agent ${id} (${error instanceof Error ? error.message : String(error)}); the call is refused rather than assumed safe`;
        break;
      }
      if (!owner.found || owner.ownerPrincipal === principal) continue;
      refusedId = id;
      reason =
        owner.ownerPrincipal === undefined
          ? `Agent ${id} was not registered by a remote principal; only principals in REMOTE_ORCHESTRATOR_PRINCIPALS may act as it`
          : `Agent ${id} belongs to another principal; a remote caller may act only as agents it registered itself`;
      break;
    }
    if (refusedId === undefined || reason === undefined) return undefined;

    const action = actionOf(args);
    const effect = classifyActionEffect(tool, action === "call" ? undefined : action);
    if (effect !== "read") {
      this.deps.audit.recordMutation({
        tool: toolName,
        action,
        target: targetOf(toolName, args),
        outcome: "error",
        durationMs: 0,
        args,
        actor: refusedId,
        principal,
        error: `PolicyDenied: ${reason}`,
      });
    }
    return {
      content: [
        { type: "text", text: `${reason}. Register your own agent with agent_work register.` },
      ],
      isError: true,
      _meta: {
        error: {
          code: POLICY_DENIED_CODE,
          policy: "agent-ownership",
          tool: toolName,
          action,
          agentId: refusedId,
          principal,
        },
      },
    };
  }

  /**
   * Refuse an AI call from an agent whose hard-stop budget is used up. Returns
   * the error result to send, or undefined to proceed. A registry that cannot
   * be read does not block the call: the post-call debit still meters it.
   */
  private async budgetGate(agentId: string): Promise<CallToolResult | undefined> {
    try {
      await this.deps.budget().assertCanSpend(agentId);
      return undefined;
    } catch (error) {
      if (!(error instanceof BudgetExhaustedError)) {
        this.deps.logger.warn(
          `Budget check failed for agent ${agentId}; proceeding: ${error instanceof Error ? error.message : String(error)}`
        );
        return undefined;
      }
      const { status } = error;
      return {
        content: [
          {
            type: "text",
            text: `${error.message} The call was rejected before any AI request was made. Raise the budget with agent_manage set_budget or wait for the budget period to reset.`,
          },
        ],
        isError: true,
        _meta: {
          error: {
            code: BUDGET_EXHAUSTED_CODE,
            agentId,
            budgetOwnerId: status.agentId,
            limit: status.totalTokens,
            used: status.usedTokens,
            remaining: status.remainingTokens,
          },
        },
      };
    }
  }
}
