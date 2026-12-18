import { randomUUID } from "node:crypto";
import { type CallToolResult, METHOD_NOT_FOUND, ProtocolError } from "@modelcontextprotocol/server";
import type { NextAction } from "../../domain/contract/actions";
import { GitHubApiError, ProjectRequiredError } from "../../domain/errors";
import { MCPContentType, MCPErrorCode } from "../../domain/mcp-types";
import { type ActionPolicy, actionDenialReason, DEFAULT_ACTION_POLICY } from "../../domain/policy";
import { PROJECT_NOT_ALLOWED_CODE } from "../../domain/repo-ref";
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
  AgentNotRegisteredError,
  type BudgetDebitFailure,
  BudgetExhaustedError,
  PrincipalBudgetExhaustedError,
} from "../../services/agent/AgentBudgetService";
import { PRDStoreError } from "../../services/ai/context/PRDStore";
import { AIServiceError } from "../../services/ai/context/response-meta";
import {
  assertDenyEntriesKnown,
  classifyActionEffect,
  parseActionPolicy,
} from "../../services/ops/action-policy";
import { resolveProjectId } from "../../services/project/default-project";
import { rootCause } from "../../services/utils/ErrorMapper";
import { A2A_ACTION_EFFECTS, A2A_TOOL } from "../a2a/PoolRequestHandler";
import { DOMAIN_EVENT_KINDS, publishDomainEvent } from "../events/DomainEventPublisher";
import { ProjectNotAllowedError, type ProjectScopeGuard } from "../github/ProjectScopeGuard";
import { getLastRateLimitReading, type RateLimitReading } from "../github/RateLimitManager";
import { RepoNotAllowedError } from "../github/RepoNotAllowedError";
import { IdempotencyConflictError } from "../idempotency";
import type { ILogger } from "../logger/index";
import { traceContext } from "../observability/CorrelationContext";
import type { MutationAuditLog } from "../observability/MutationAuditLog";
import { withSpan } from "../observability/otel";
import { isAiSpendingCall } from "../tools/ai-spending-tools";
import { TOOL_SCHEMA_VERSIONS } from "../tools/compound/schema-version";
import { notFoundGuidance } from "../tools/compound/shared/errors";
import { ToolResultFormatter } from "../tools/ToolResultFormatter";
import { ToolTelemetry } from "../tools/ToolTelemetry";
import { type ToolDefinition, ToolValidator } from "../tools/ToolValidator";
import { type AgentOwnerLookup, findOwnershipRefusal } from "./agent-ownership";
import { withBudgetDebitFailure } from "./budget-debit-meta";
import { currentPrincipal } from "./caller-context";
import type { TraceParent } from "./traceparent";

/** Error code reported when a hard-stop agent budget refuses an AI tool call. */
export const BUDGET_EXHAUSTED_CODE = "BudgetExhausted";

/** Error code reported when a remote principal's aggregate token ceiling (`PRINCIPAL_BUDGET_TOKENS`) refuses an AI tool call. */
export const PRINCIPAL_BUDGET_EXHAUSTED_CODE = "PRINCIPAL_BUDGET_EXHAUSTED";

/** Error code reported when an AI call's budget could not be checked (the gate fails closed). */
export const BUDGET_UNVERIFIED_CODE = "BudgetUnverified";

/** Error code reported when a caller with several agents does not say which one an AI call is charged to. */
export const AGENT_ID_REQUIRED_CODE = "AgentIdRequired";

/** Error code reported when the permission policy refuses a call. */
export const POLICY_DENIED_CODE = "PolicyDenied";

/** Error code of a GitHub not-found that no executor turned into an entity-specific code. */
export const NOT_FOUND_CODE = "NOT_FOUND";

/** Error code of an `idempotencyKey` reused with different arguments. */
export const IDEMPOTENCY_CONFLICT_CODE = "IDEMPOTENCY_CONFLICT";

/** Error code of a GitHub 422 (REST `VALIDATION_FAILED`, GraphQL `UNPROCESSABLE`) that no executor turned into its own refusal. */
export const VALIDATION_FAILED_CODE = "VALIDATION_FAILED";

function rootMessage(error: unknown): string {
  const cause = rootCause(error);
  return cause instanceof Error ? cause.message : String(cause);
}

function isNotFound(error: unknown): boolean {
  const cause = rootCause(error);
  if (cause instanceof ProtocolError) return false;
  const code = ToolValidator.classifyError(cause, "").code;
  return (
    code === MCPErrorCode.RESOURCE_NOT_FOUND ||
    code === MCPErrorCode.GITHUB_NOT_FOUND ||
    /Could not resolve to a node with the global id/i.test(rootMessage(error))
  );
}

/** The GitHub 422 classified as validation failure behind an error, if any. */
function validationFailure(error: unknown): GitHubApiError | undefined {
  const cause = rootCause(error);
  return cause instanceof GitHubApiError &&
    cause.status === 422 &&
    cause.code === VALIDATION_FAILED_CODE
    ? cause
    : undefined;
}

/** First identifying argument's value (`PVT_x`, `42`), for a hint when the error text names no id. */
function firstIdArg(args: unknown): string | undefined {
  const bag = asArgs(args);
  for (const key of TARGET_KEYS) {
    const value = bag[key];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return undefined;
}

/**
 * Whether the call names an action the tool declares. An unknown action is an argument error
 * (validation reports the valid ones), so the policy does not pre-empt it.
 */
function knowsAction(tool: ToolDefinition<unknown>, args: unknown): boolean {
  if (!tool.actionEffects) return true;
  const action = asArgs(args).action;
  return typeof action === "string" && Object.hasOwn(tool.actionEffects, action);
}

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
  budget: () => Pick<AgentBudgetService, "reserveSpend" | "debitMeteredWithRetry">;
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
  agentOwner?: AgentOwnerLookup;
  /** Remote principals allowed to act as any agent; defaults to `REMOTE_ORCHESTRATOR_PRINCIPALS`. Read on every call. */
  orchestratorPrincipals?: () => readonly string[];
  /**
   * The budget-owning (root) agents a remote principal registered: the identity an AI-spending
   * call is charged to when the caller names none. Defaults to the agent registry of the DI container.
   */
  principalAgents?: (principal: string) => Promise<readonly string[]>;
  /**
   * The project fence: every `projectId` (and the project owner of `manage_project`) a call names
   * must belong to GITHUB_OWNER or an owner of GITHUB_REPO_ALLOWLIST. The server supplies the
   * process-wide guard; when omitted no project is judged.
   */
  projectScope?: () => Pick<ProjectScopeGuard, "assertProject" | "assertOwner">;
}

/** Every project node id a call names: `projectId` and the `projectIds` list. */
function projectIdsOf(args: unknown): string[] {
  const bag = asArgs(args);
  const ids = new Set<string>();
  if (typeof bag.projectId === "string" && bag.projectId !== "") ids.add(bag.projectId);
  if (Array.isArray(bag.projectIds)) {
    for (const value of bag.projectIds) {
      if (typeof value === "string" && value !== "") ids.add(value);
    }
  }
  return [...ids];
}

/** Owner logins `manage_project` is asked to act under (`owner` creates/links, `org` teams/templates, `targetOwner` where a template copy lands). */
function projectOwnersOf(toolName: string, args: unknown): string[] {
  if (toolName !== "manage_project") return [];
  const bag = asArgs(args);
  return [bag.owner, bag.org, bag.targetOwner].filter(
    (v): v is string => typeof v === "string" && v !== ""
  );
}

/** The root agents `principal` registered, from the DI registry (imported lazily like `registryAgentOwner`). */
async function registryPrincipalAgents(principal: string): Promise<readonly string[]> {
  const { container } = await import("../../container");
  const agents = await container
    .resolve<{
      listAgents(): Promise<Array<{ id: string; ownerPrincipal?: string; parentAgentId?: string }>>;
    }>("AgentStore")
    .listAgents();
  return agents
    .filter((a) => a.ownerPrincipal === principal && a.parentAgentId === undefined)
    .map((a) => a.id);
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
async function registryAgentOwner(agentId: string): ReturnType<AgentOwnerLookup> {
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
    // An entry naming no registered tool or action would deny nothing: refuse it at startup too.
    // `a2a` is the A2A pseudo-tool: not registered, but its writes are policed and audited.
    if (fromEnv)
      assertDenyEntriesKnown(fromEnv, (name) =>
        name === A2A_TOOL
          ? { actionEffects: A2A_ACTION_EFFECTS }
          : deps.registry.getTool<unknown>(name)
      );
    this.policy = deps.policy ?? (() => fromEnv ?? DEFAULT_ACTION_POLICY);
  }

  /**
   * The policy refusal `dispatch` would answer for this call, or undefined when the policy
   * allows it, the tool or action is unknown (argument validation reports those) or the
   * arguments are fine. The MCP guard calls it before its own argument validation so a
   * forbidden action answers PolicyDenied however malformed its arguments are.
   */
  policyRefusal(toolName: string, args: unknown): CallToolResult | undefined {
    const tool = this.deps.registry.getTool<unknown>(toolName);
    if (!tool || !knowsAction(tool, args)) return undefined;
    const denied = this.policyGate(toolName, tool, args, agentIdOf(args));
    if (!denied) return undefined;
    ToolTelemetry.getInstance().recordCall(toolName, 0, true);
    const schemaVersion = Object.hasOwn(TOOL_SCHEMA_VERSIONS, toolName)
      ? TOOL_SCHEMA_VERSIONS[toolName]
      : undefined;
    return schemaVersion ? { ...denied, _meta: { ...denied._meta, schemaVersion } } : denied;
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
              this.notFoundRefusal(error, toolName, tool, args) ??
              this.validationRefusal(error, toolName, tool, args) ??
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
    // Policy answers before argument validation: a write the policy forbids is PolicyDenied
    // whatever its arguments look like. Only an unknown action stays an argument error.
    const policyDenied = knowsAction(tool, args)
      ? this.policyGate(toolName, tool, args, agentIdOf(args))
      : undefined;
    if (policyDenied) {
      ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
      return policyDenied;
    }
    const validatedArgs = ToolValidator.validate(
      toolName,
      withDefaultProject(tool, args),
      tool.schema
    );
    // Trace context lets AI middleware attribute server-side token spend to
    // the acting agent. `agentId` is present only on tools that declare one; a remote
    // caller that names none is charged to the agent its principal registered.
    const named = agentIdOf(validatedArgs);

    // An unknown action passed the check above unjudged; validation did not reject it, so the
    // policy still sees it (its effect is unknown, hence treated as a write).
    const denied =
      this.policyGate(toolName, tool, validatedArgs, named) ??
      (await this.principalGate(toolName, tool, validatedArgs)) ??
      (await this.projectScopeGate(toolName, tool, validatedArgs, named));
    if (denied) {
      ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
      return denied;
    }

    const binding = await this.bindAgent(toolName, validatedArgs, named);
    if ("refusal" in binding) {
      ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
      return binding.refusal;
    }
    const agentId = binding.agentId;

    // The gate reserves the call's worst-case spend until its debit has landed, so concurrent
    // calls cannot all pass a budget only one of them fits in.
    let release = (): void => undefined;
    if (agentId && isAiSpendingCall(toolName, validatedArgs)) {
      const gate = await this.budgetGate(agentId);
      if ("refusal" in gate) {
        ToolTelemetry.getInstance().recordCall(toolName, Date.now() - start, true);
        return gate.refusal;
      }
      release = gate.release;
    }
    try {
      return await this.executeCall(toolName, tool, validatedArgs, agentId, start, traceparent);
    } finally {
      release();
    }
  }

  /** Execute a call that passed every gate, then debit its metered tokens and shape the result. */
  private async executeCall(
    toolName: string,
    tool: ToolDefinition<unknown>,
    validatedArgs: unknown,
    agentId: string | undefined,
    start: number,
    traceparent?: TraceParent
  ): Promise<CallToolResult> {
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
    // Debit once per tool call, not per AI call: AgentStore is GitHub-backed,
    // so every debit is a read plus a compare-and-swap commit. It runs in a `finally`: tokens
    // an AI call spent before it threw or timed out were paid to the provider all the same.
    // The debit is retried once; one that still cannot be written never fails the tool call
    // that already ran - it is parked in the unpaid-debit ledger, logged and reported in
    // `_meta` (on the success path; a thrown call has no response to carry it).
    let budgetWarningLine: string | undefined;
    let debitFailure: BudgetDebitFailure | undefined;
    let result: unknown;
    try {
      result = isMutatingCall(tool, validatedArgs)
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
    } finally {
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
    }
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
   * Services wrap what they throw in a `ToolFailure` (`safeCall`); the typed error is its root cause.
   */
  private typedErrorResult(thrown: unknown): CallToolResult | undefined {
    const error = rootCause(thrown);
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
    if (error instanceof IdempotencyConflictError) {
      return {
        content: [{ type: "text", text: error.message }],
        isError: true,
        _meta: { error: { code: IDEMPOTENCY_CONFLICT_CODE, key: error.key } },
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
   * A GitHub "not found" (unknown node id, missing resource) that no executor turned into its own
   * typed refusal: `{ok:false, code:"NOT_FOUND", state:{hint}, nextActions}` as an `isError`
   * result, the same answer from every tool, instead of a protocol-level numeric code.
   */
  private notFoundRefusal(
    error: unknown,
    toolName: string,
    tool: ToolDefinition<unknown>,
    args: unknown
  ): CallToolResult | undefined {
    if (!isNotFound(error)) return undefined;
    const message = error instanceof Error ? error.message : String(error);
    const id =
      /global id '([^']+)'/.exec(rootMessage(error))?.[1] ??
      /(?:id|node)[^'"]*['"]([^'"]+)['"]/i.exec(message)?.[1] ??
      firstIdArg(args);
    const { hint, nextActions } = notFoundGuidance(toolName, id);
    const outcome = { ok: false, code: NOT_FOUND_CODE, state: { hint }, nextActions };
    return {
      content: [
        { type: "text", text: `${hint} ${ToolValidator.mapGitHubError(error, toolName).message}` },
      ],
      ...(tool.outputSchema ? { structuredContent: outcome } : {}),
      isError: true,
      _meta: { error: { code: NOT_FOUND_CODE, hint } },
    };
  }

  /**
   * A GitHub 422 that no executor turned into its own typed refusal: `{ok:false,
   * code:"VALIDATION_FAILED", state:{message, hint}, nextActions}` as an `isError` result, so the
   * caller sees GitHub's reason and the action's parameters instead of a protocol-level error.
   */
  private validationRefusal(
    error: unknown,
    toolName: string,
    tool: ToolDefinition<unknown>,
    args: unknown
  ): CallToolResult | undefined {
    const failure = validationFailure(error);
    if (!failure) return undefined;
    const action = actionOf(args);
    const message = ToolValidator.mapGitHubError(failure, toolName).message;
    const hint = `GitHub understood the request and refuses it as invalid. Check the arguments against the parameters of ${toolName}${action === "call" ? "" : `.${action}`}, then retry.`;
    const nextActions: NextAction[] = [
      {
        tool: "discover_tools",
        args: { tool: toolName, ...(action === "call" ? {} : { action }) },
        effect: "read",
        reason: "Read this action's parameters and their constraints.",
      },
    ];
    const outcome = {
      ok: false,
      code: VALIDATION_FAILED_CODE,
      state: { message, hint },
      nextActions,
    };
    return {
      content: [{ type: "text", text: `${message} ${hint}` }],
      ...(tool.outputSchema ? { structuredContent: outcome } : {}),
      isError: true,
      _meta: { error: { code: VALIDATION_FAILED_CODE, message, hint } },
    };
  }

  /**
   * Refuse a call that names a project (or a project owner) outside GITHUB_OWNER and the owners of
   * GITHUB_REPO_ALLOWLIST: `PROJECT_NOT_ALLOWED` with the allowed owners and how to allow one. An
   * unknown project id is not judged here; the executor answers it NOT_FOUND. A refused write is
   * audited so attempts stay visible.
   */
  private async projectScopeGate(
    toolName: string,
    tool: ToolDefinition<unknown>,
    args: unknown,
    agentId: string | undefined
  ): Promise<CallToolResult | undefined> {
    const scope = this.deps.projectScope?.();
    if (!scope) return undefined;
    try {
      for (const owner of projectOwnersOf(toolName, args)) scope.assertOwner(owner);
      for (const id of projectIdsOf(args)) await scope.assertProject(id);
      return undefined;
    } catch (error) {
      if (!(error instanceof ProjectNotAllowedError)) throw error;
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
          actor: agentId ?? this.deps.tokenIdentity?.() ?? "token",
          principal: currentPrincipal(),
          error: `${PROJECT_NOT_ALLOWED_CODE}: ${error.message}`,
        });
      }
      const state = {
        ...(error.projectId === undefined ? {} : { projectId: error.projectId }),
        owner: error.owner,
        allowedOwners: [...error.allowedOwners],
        hint: error.hint,
      };
      const nextActions: NextAction[] = [
        {
          tool: "manage_project",
          args: { action: "list" },
          effect: "read",
          reason: "List the projects of the configured repository, whose ids are allowed.",
        },
      ];
      return {
        content: [{ type: "text", text: `${error.message} ${error.hint}` }],
        ...(tool.outputSchema
          ? { structuredContent: { ok: false, code: error.code, state, nextActions } }
          : {}),
        isError: true,
        _meta: { error: { code: error.code, ...state } },
      };
    }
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

    const refusal = await findOwnershipRefusal(
      principal,
      ids,
      this.deps.agentOwner ?? registryAgentOwner,
      orchestrators
    );
    if (refusal === undefined) return undefined;
    const { agentId: refusedId, reason } = refusal;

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
   * The agent an AI-spending call is charged to. A named agent (already checked against the
   * principal by `principalGate`) is used as given. A remote caller that names none is bound to the
   * single root agent its principal registered; when it has several, only an orchestrator may
   * leave the agent out (it acts for many), any other caller must name one: an unnamed call
   * would otherwise spend outside every budget. Fails closed when the registry cannot say.
   */
  private async bindAgent(
    toolName: string,
    args: unknown,
    named: string | undefined
  ): Promise<{ agentId: string | undefined } | { refusal: CallToolResult }> {
    const principal = currentPrincipal();
    if (named !== undefined || principal === undefined || !isAiSpendingCall(toolName, args)) {
      return { agentId: named };
    }
    const orchestrators = (this.deps.orchestratorPrincipals ?? getRemoteOrchestratorPrincipals)();
    if (orchestrators.includes(principal)) return { agentId: undefined };
    let owned: readonly string[];
    try {
      owned = await (this.deps.principalAgents ?? registryPrincipalAgents)(principal);
    } catch (error) {
      return {
        refusal: this.budgetRefusal(
          `Could not verify which agent budget this call is charged to (${error instanceof Error ? error.message : String(error)}); ` +
            `the call is refused rather than run outside every budget.`,
          BUDGET_UNVERIFIED_CODE,
          {}
        ),
      };
    }
    if (owned.length === 0) {
      // No agent, no budget to charge: an unbound remote call would spend outside every budget.
      const nextActions: NextAction[] = [
        {
          tool: "agent_work",
          args: { action: "register" },
          effect: "write",
          reason: "Register your agent so AI calls are charged to its budget.",
        },
      ];
      return {
        refusal: this.budgetRefusal(
          "This principal has no registered agent, so the call cannot be charged to a budget. Register one with agent_work register, then retry.",
          AGENT_ID_REQUIRED_CODE,
          { nextActions }
        ),
      };
    }
    if (owned.length === 1) return { agentId: owned[0] };
    return {
      refusal: this.budgetRefusal(
        `This principal owns ${owned.length} agents: pass agentId so the call is charged to the right budget.`,
        AGENT_ID_REQUIRED_CODE,
        { agents: owned }
      ),
    };
  }

  private budgetRefusal(
    text: string,
    code: string,
    detail: Record<string, unknown>
  ): CallToolResult {
    return {
      content: [{ type: "text", text }],
      isError: true,
      _meta: { error: { code, ...detail } },
    };
  }

  /**
   * Admit an AI call from an agent, or refuse it: the hard-stop budget is used up, the budget
   * left is already spoken for by calls in flight, or the registry cannot say (the gate fails
   * CLOSED: an unreadable budget is not an unspent one). On admission the call's worst-case spend is
   * reserved until `release` runs, which the caller does after the debit has landed.
   */
  private async budgetGate(
    agentId: string
  ): Promise<{ release: () => void } | { refusal: CallToolResult }> {
    try {
      const reservation = await this.deps.budget().reserveSpend(agentId);
      return { release: reservation.release };
    } catch (error) {
      if (error instanceof PrincipalBudgetExhaustedError) {
        return {
          refusal: {
            content: [
              {
                type: "text",
                text:
                  `${error.message} The call was rejected before any AI request was made. ` +
                  `The ceiling covers every agent this principal owns, deregistered ones included, so a new agent does not lift it. ` +
                  `Only the server operator can raise it (PRINCIPAL_BUDGET_TOKENS), or an orchestrator principal can make the call; it also falls away when the agents' budget periods reset.`,
              },
            ],
            isError: true,
            _meta: {
              error: {
                code: PRINCIPAL_BUDGET_EXHAUSTED_CODE,
                agentId,
                principal: error.principal,
                limit: error.ceiling,
                used: error.spent,
                reserved: error.reserved,
              },
            },
          },
        };
      }
      if (error instanceof AgentNotRegisteredError) {
        const nextActions: NextAction[] = [
          {
            tool: "agent_work",
            args: { action: "register" },
            effect: "write",
            reason: "Register your agent so AI calls are charged to its budget.",
          },
        ];
        return {
          refusal: this.budgetRefusal(
            `${error.message} The call was rejected before any AI request was made. Register an agent with agent_work register, then pass its id as agentId.`,
            AGENT_ID_REQUIRED_CODE,
            { agentId, nextActions }
          ),
        };
      }
      if (!(error instanceof BudgetExhaustedError)) {
        const reason = error instanceof Error ? error.message : String(error);
        this.deps.logger.error(
          `Budget check failed for agent ${agentId}; refusing the call: ${reason}`
        );
        return {
          refusal: this.budgetRefusal(
            `The budget of agent ${agentId} could not be checked (${reason}). The call was rejected before any AI request was made rather than run outside the hard stop; retry shortly.`,
            BUDGET_UNVERIFIED_CODE,
            { agentId }
          ),
        };
      }
      const { status } = error;
      return {
        refusal: {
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
        },
      };
    }
  }
}
