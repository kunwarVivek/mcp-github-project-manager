#!/usr/bin/env node
import {
  type CallToolResult,
  INTERNAL_ERROR,
  type McpServer,
  ProtocolError,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { DependencyContainer } from "tsyringe";
import { configureContainer } from "./container";
import { InsightRoleSchema } from "./domain/insights/types";
import { countOf } from "./domain/text";
import {
  A2A_ENABLED,
  A2A_PROJECT_ID,
  A2A_PUBLIC_URL,
  A2A_TASK_LABEL,
  AGENT_RECLAIM_ENABLED,
  AGENT_RECLAIM_INTERVAL_MS,
  AGUI_DEBOUNCE_MS,
  AGUI_ENABLED,
  AGUI_KEEPALIVE_MS,
  AGUI_MAX_QUEUE,
  AGUI_REFRESH_MS,
  CACHE_DIRECTORY,
  CLI_OPTIONS,
  COPILOT_AGENT_ENABLED,
  DASHBOARD_ENABLED,
  EVENTS_ALLOW_UNAUTHENTICATED,
  GITHUB_OWNER,
  GITHUB_REPO,
  getGhCliTokenSource,
  getSecret,
  HTTP_HOST,
  HTTP_PORT,
  INSIGHT_PUSH_INTERVAL_MS,
  MCP_HTTP_ENABLED,
  OAUTH_AUDIENCE,
  OAUTH_ISSUER,
  OAUTH_JWKS_URI,
  OAUTH_REQUIRED_SCOPES,
  OAUTH_RESOURCE_URL,
  PROJECT_ID,
  SSE_ENABLED,
  SYNC_ENABLED,
  SYNC_TIMEOUT_MS,
  WEBHOOK_SECRET,
} from "./env";
import { createA2aConfig } from "./infrastructure/a2a/create-a2a-config";
import { registerCopilotWebhookSync } from "./infrastructure/agent/CopilotWebhookSync";
import type { ResourceCache } from "./infrastructure/cache/ResourceCache";
import { createDashboardApi } from "./infrastructure/dashboard/createDashboardApi";
import { createContentRefResolver } from "./infrastructure/events/ContentRefResolver";
import {
  DomainEventPublisher,
  insightPushToDomainEvent,
  setDomainEventPublisher,
} from "./infrastructure/events/DomainEventPublisher";
import type { EventStore } from "./infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "./infrastructure/events/EventSubscriptionManager";
import type {
  GitHubWebhookHandler,
  ResourceEvent,
} from "./infrastructure/events/GitHubWebhookHandler";
import { registerPoolWebhookSync } from "./infrastructure/events/PoolWebhookSync";
import { GitHubAuthUnavailableError } from "./infrastructure/github/auth/GitHubAuth";
import { warnOnMissingGhScopes } from "./infrastructure/github/auth/gh/ghScopeWarning";
import { resolveGitHubAuth } from "./infrastructure/github/auth/resolveGitHubAuth";
import type { GitHubRepositoryFactory } from "./infrastructure/github/GitHubRepositoryFactory";
import { createInboundAuthenticator } from "./infrastructure/http/auth/createInboundAuthenticator";
import { HttpServer } from "./infrastructure/http/HttpServer";
import type { A2aConfig } from "./infrastructure/http/routes/a2a";
import type { AguiConfig } from "./infrastructure/http/routes/agui-hub";
import { getIdempotencyStore } from "./infrastructure/idempotency/IdempotencyStore";
import type { InsightPushBaselineStore } from "./infrastructure/insights/InsightPushBaselineStore";
import type { GracefulShutdown } from "./infrastructure/lifecycle/GracefulShutdown";
import { type ILogger, logger, redactSecretPatterns } from "./infrastructure/logger/index";
import { AttentionNotifier } from "./infrastructure/mcp/attention-notifier";
import { currentPrincipal } from "./infrastructure/mcp/caller-context";
import { createMcpServer } from "./infrastructure/mcp/create-mcp-server";
import { ToolDispatcher } from "./infrastructure/mcp/ToolDispatcher";
import type { TraceParent } from "./infrastructure/mcp/traceparent";
import {
  auditLogConfigFromEnv,
  type MutationAuditLog,
} from "./infrastructure/observability/MutationAuditLog";
import {
  initTelemetry,
  shutdownTelemetry,
  type TelemetryConfig,
} from "./infrastructure/observability/otel";
import type { FilePersistenceAdapter } from "./infrastructure/persistence/FilePersistenceAdapter";
import { registerCompoundExecutors } from "./infrastructure/tools/compound/register-executors";
import { setTokenIdentity } from "./infrastructure/tools/compound/shared/runtime";
import type { ToolPreset } from "./infrastructure/tools/compound/tool-presets";
import { specTools } from "./infrastructure/tools/compound/tools";
import { getCopilotWorkerService } from "./infrastructure/tools/shared-services";
import { ToolRegistry } from "./infrastructure/tools/ToolRegistry";
import type { AgentBudgetService } from "./services/agent/AgentBudgetService";
import type { AgentReclaimScheduler } from "./services/agent/AgentReclaimScheduler";
import type { AIServiceFactory } from "./services/ai/AIServiceFactory";
import {
  clientSupportsSampling,
  createClientSamplingFn,
} from "./services/ai/SamplingLanguageModel";
import type { BriefService } from "./services/briefs/BriefService";
import { DashboardStateService } from "./services/dashboard/DashboardStateService";
import { GitHubStateSyncService } from "./services/GitHubStateSyncService";
import { InsightScheduler } from "./services/insights/InsightScheduler";
import type { InsightService } from "./services/insights/InsightService";
import type { ProjectSnapshotService } from "./services/insights/ProjectSnapshotService";
import type { ProjectManagementService } from "./services/ProjectManagementService";
import { PACKAGE_VERSION } from "./version";

class GitHubProjectManagerServer {
  /** The most recently built MCP server; set by `createServer`, which `run()` drives. */
  private server?: McpServer;
  /** Pushes `resources/updated` for the attention digests to subscribed stdio clients. */
  private readonly attentionNotifier = new AttentionNotifier();
  /** Handle from serveStdio; kept so shutdown can close the transport. */
  private stdioHandle?: ReturnType<typeof serveStdio>;
  private di: DependencyContainer;
  private service: ProjectManagementService;
  /** `<mode> (<source>)` of the GitHub credential resolved at startup; never a token. */
  private authDescription: string;
  private toolRegistry: ToolRegistry;
  private dispatcher: ToolDispatcher;
  private logger: ILogger;

  // AI-powered automation services
  private aiFactory: AIServiceFactory;

  // Persistence and sync components
  private cache: ResourceCache;
  private persistence: FilePersistenceAdapter;
  private syncService?: GitHubStateSyncService;

  // Event system components
  private webhookHandler: GitHubWebhookHandler;
  private subscriptionManager: EventSubscriptionManager;
  private eventStore: EventStore;
  private httpServer?: HttpServer;
  private unsubscribeCopilotSync?: () => void;
  private unsubscribePoolSync?: () => void;
  private gracefulShutdown: GracefulShutdown;

  // Observability
  private audit: MutationAuditLog;
  private telemetryConfig: TelemetryConfig;

  // Agent orchestration
  private reclaimScheduler: AgentReclaimScheduler;

  // Preventive push of insights onto the event stream (off unless configured)
  private insightScheduler?: InsightScheduler;
  /** Login of the token, resolved once in the background; audit actor when no agent id is given. */
  private tokenLogin?: string;

  constructor() {
    this.logger = logger;

    // Resolve the credential up front so a missing one fails fast with the full
    // list of supported methods (GitHubAuthUnavailableError). Only mode/source
    // are retained: nothing here ever handles token characters. Build every
    // entry-point component through the DI container.
    const auth = resolveGitHubAuth();
    this.authDescription = `${auth.mode} (${auth.source})`;
    // A gh token can lack the `project` scope. Check once, in the background:
    // it only ever logs, so startup never waits on the network.
    const ghTokenSource = auth.source === "gh-cli" ? getGhCliTokenSource() : undefined;
    if (ghTokenSource) {
      void warnOnMissingGhScopes({ tokenSource: ghTokenSource, logger: this.logger });
    }
    this.di = configureContainer(auth, GITHUB_OWNER, GITHUB_REPO);
    this.service = this.di.resolve("ProjectManagementService");
    this.aiFactory = this.di.resolve("AIServiceFactory");
    this.cache = this.di.resolve("ResourceCache");
    this.persistence = this.di.resolve("FilePersistenceAdapter");
    this.webhookHandler = this.di.resolve("GitHubWebhookHandler");
    this.subscriptionManager = this.di.resolve("EventSubscriptionManager");
    this.eventStore = this.di.resolve("EventStore");
    this.gracefulShutdown = this.di.resolve("GracefulShutdown");
    this.audit = this.di.resolve("MutationAuditLog");
    this.telemetryConfig = this.di.resolve("TelemetryConfig");

    // Enable AI resilience (circuit breaker + retry + timeout) for all
    // executeWithResilience() calls. Opt-in: existing direct generateText/
    // generateObject calls are unaffected; services must explicitly wrap
    // via factory.executeWithResilience() to benefit.
    this.aiFactory.enableResilience();

    // Auto-reclaim scheduler: server-side self-healing for the agent swarm
    this.reclaimScheduler = this.di.resolve("AgentReclaimScheduler");
    this.reclaimScheduler.start();

    // Get the tool registry instance
    this.toolRegistry = ToolRegistry.getInstance();
    this.dispatcher = new ToolDispatcher({
      registry: this.toolRegistry,
      // Resolved lazily: only agent calls ever touch the budget registry.
      budget: () => this.di.resolve<AgentBudgetService>("AgentBudgetService"),
      audit: this.audit,
      logger: this.logger,
      tokenIdentity: () => currentPrincipal() ?? this.tokenLogin,
    });
    this.registerToolExecutors();
    this.setupEventHandlers();
    this.logAIServiceStatus();
    this.logToolRegistrationStatus();
    // Transport errors are reported via serveStdio's `onerror` callback in run().

    // Install graceful shutdown with in-flight draining
    this.gracefulShutdown.installSignalHandlers(async () => {
      await this.shutdown();
    });
  }

  /**
   * Log AI service status during startup
   */
  private logAIServiceStatus(): void {
    try {
      const validation = this.aiFactory.validateConfiguration();

      this.logger.info("🤖 AI Service Status Check");

      if (validation.hasAnyProvider) {
        this.logger.info(`✅ AI Services Available: ${validation.available.join(", ")}`);
        this.logger.info(`📊 Available Models: ${validation.availableModels.join(", ")}`);

        if (validation.unavailableModels.length > 0) {
          this.logger.warn(`⚠️  Unavailable Models: ${validation.unavailableModels.join(", ")}`);
        }

        if (validation.missing.length > 0) {
          this.logger.warn(`🔑 Missing API Keys: ${validation.missing.join(", ")}`);
        }

        this.logger.info(
          "🎯 AI-powered tools are ready: ai_generate, ai_analyze, ai_plan (see discover_tools for their actions)"
        );
      } else {
        this.logger.warn("⚠️  No AI providers configured - AI features will be unavailable");
        this.logger.warn(`🔑 Missing API Keys: ${validation.missing.join(", ")}`);
        this.logger.info(
          "💡 To enable AI features, set at least one of these environment variables:"
        );
        this.logger.info("   - ANTHROPIC_API_KEY (recommended)");
        this.logger.info("   - OPENAI_API_KEY");
        this.logger.info("   - GOOGLE_API_KEY");
        this.logger.info("   - GOOGLE_VERTEX_PROJECT (Gemini via Vertex AI + Google ADC)");
        this.logger.info("   - PERPLEXITY_API_KEY");
        this.logger.info("🚀 Non-AI GitHub project management features remain fully functional");
      }
    } catch (error) {
      this.logger.error("Failed to check AI service status:", error);
      this.logger.warn("⚠️  AI service status unknown - continuing with startup");
    }
  }

  /**
   * Log tool registration status and verify MCP compliance
   */
  private logToolRegistrationStatus(): void {
    try {
      const tools = this.toolRegistry.getToolsForMCP();
      const toolCount = tools.length;

      // Count tools with various MCP compliance features
      const toolsWithAnnotations = tools.filter((t) => t.annotations !== undefined);
      const toolsWithOutputSchema = tools.filter((t) => t.outputSchema !== undefined);
      const toolsWithTitle = tools.filter((t) => t.title !== undefined);

      this.logger.info(`📦 Tool Registration Status: ${toolCount} tools registered`);

      // Annotation breakdown by behavior type
      const readOnly = toolsWithAnnotations.filter((t) => t.annotations?.readOnlyHint === true);
      const destructive = toolsWithAnnotations.filter(
        (t) => t.annotations?.destructiveHint === true
      );
      const idempotent = toolsWithAnnotations.filter((t) => t.annotations?.idempotentHint === true);

      this.logger.info(
        `   Annotations: ${toolsWithAnnotations.length}/${toolCount} (readOnly: ${readOnly.length}, destructive: ${destructive.length}, idempotent: ${idempotent.length})`
      );
      this.logger.info(`   Output Schemas: ${toolsWithOutputSchema.length}/${toolCount}`);
      this.logger.info(`   Titles: ${toolsWithTitle.length}/${toolCount}`);

      // Warn if any tools are missing compliance features
      if (toolsWithAnnotations.length < toolCount) {
        const missing = tools.filter((t) => !t.annotations).map((t) => t.name);
        this.logger.warn(`⚠️  Tools missing annotations: ${missing.join(", ")}`);
      }

      if (toolsWithOutputSchema.length < toolCount) {
        const missing = tools.filter((t) => !t.outputSchema).map((t) => t.name);
        if (missing.length <= 5) {
          this.logger.debug(`Tools without outputSchema: ${missing.join(", ")}`);
        }
      }
    } catch (error) {
      this.logger.error("Failed to check tool registration status:", error);
    }
  }

  /**
   * Register the tool executors with the ToolRegistry.
   *
   * Only the COMPOUND tools get executors. `dispatchTool` looks the tool up by
   * the name the MCP client called, and MCP clients only ever see the compound
   * surface (`ToolRegistry.getToolsForMCP`). The granular tools stay DEFINED in
   * the registry as internal implementation contracts (documented in
   * docs/TOOLS.md); an executor registered under a granular name can never be
   * dispatched, so registering one is dead weight.
   *
   * `src/__tests__/unit/infrastructure/tools/tool-registration.test.ts` pins
   * that invariant: every registered executor name must be a public tool name.
   */
  private registerToolExecutors(): void {
    registerCompoundExecutors(this.toolRegistry);
  }

  /**
   * Build one MCP server with every tool, resource and prompt registered.
   *
   * `serveStdio` calls this per connection and once for each `server/discover`
   * probe, so it must return a fresh instance each time (see
   * `createMcpServer`). The newest instance is kept as `this.server` for
   * sampling and shutdown. Tools share one dispatcher, which carries the
   * shutdown gate, in-flight tracking and result formatting; resources expose
   * the same GitHub-backed state read-only, and prompts are self-contained
   * message templates that never call GitHub.
   */
  private createServer(): McpServer {
    this.server = this.buildMcpServer();
    this.attentionNotifier.attach(this.server);
    return this.server;
  }

  /**
   * One fully registered MCP server that is not remembered. The remote
   * `POST /mcp` endpoint builds one per request; keeping them out of
   * `this.server` leaves sampling and shutdown bound to the stdio connection.
   * `preset` is the role preset of that request (`/mcp?preset=`); absent = `MCP_TOOL_PRESET`.
   */
  private buildMcpServer(preset?: ToolPreset): McpServer {
    return createMcpServer({
      name: "github-project-manager",
      version: PACKAGE_VERSION,
      tools: this.toolRegistry.getToolsForMCP(preset),
      specTools,
      dispatch: (name, args, trace) => this.dispatchTool(name, args, trace),
      resources: {
        service: this.service,
        toolRegistry: this.toolRegistry,
        agentStore: this.di.resolve("AgentStore"),
        aiFactory: this.aiFactory,
        logger: this.logger,
        serverVersion: PACKAGE_VERSION,
        toolPreset: preset,
        attention: {
          insights: this.di.resolve<InsightService>("InsightService"),
          projectId: PROJECT_ID,
        },
      },
    });
  }

  /**
   * Execute one tool call under the shutdown gate and in-flight tracking.
   *
   * `ToolDispatcher` owns the error contract: an unknown tool is a protocol
   * fault (JSON-RPC error); every other failure is a `{ isError: true }` result
   * the model can read and recover from.
   */
  private async dispatchTool(
    toolName: string,
    args: unknown,
    trace?: { traceparent?: TraceParent }
  ): Promise<CallToolResult> {
    if (this.gracefulShutdown.shuttingDown) {
      throw new ProtocolError(INTERNAL_ERROR, "Server is shutting down — no new requests accepted");
    }

    this.gracefulShutdown.trackStart();
    try {
      return await this.dispatcher.dispatch(toolName, args, trace);
    } finally {
      this.gracefulShutdown.trackEnd();
    }
  }

  /**
   * Setup event handlers for the event system
   */
  private setupEventHandlers(): void {
    // Handle events from subscription manager
    this.subscriptionManager.on("internalEvent", ({ event }) => {
      this.logger.debug(
        `Internal event notification: ${event.type} ${event.resourceType} ${event.resourceId}`
      );
      // Handle internal events (e.g., cache invalidation)
      this.handleInternalEvent(event);
    });

    // Server-originated events (tool mutations, pushed insights) join the same
    // stored, subscribable stream as webhook events. The publisher and the
    // webhook path both persist before notifying, so nothing re-stores here.
    const publisher = new DomainEventPublisher(this.eventStore, this.subscriptionManager);
    setDomainEventPublisher(publisher);
    this.startInsightScheduler(publisher);
  }

  /**
   * Start the preventive insight push when INSIGHT_PUSH_INTERVAL_MS > 0 and
   * PROJECT_ID names the project to watch; otherwise stay off and say why.
   */
  private startInsightScheduler(publisher: DomainEventPublisher): void {
    if (INSIGHT_PUSH_INTERVAL_MS <= 0) {
      return;
    }
    if (!PROJECT_ID) {
      this.logger.warn(
        "Insight push is off: INSIGHT_PUSH_INTERVAL_MS is set but PROJECT_ID (the GitHub Project node id to watch) is not."
      );
      return;
    }
    const insights = this.di.resolve<InsightService>("InsightService");
    this.insightScheduler = new InsightScheduler({
      intervalMs: INSIGHT_PUSH_INTERVAL_MS,
      run: () => insights.listAll(PROJECT_ID),
      baseline: this.di.resolve<InsightPushBaselineStore>("InsightPushBaselineStore"),
      publish: async (push) => {
        await publisher.publish(insightPushToDomainEvent(push));
        // MCP clients subscribed to github://attention/{role} learn of it within this tick.
        void this.attentionNotifier.notify(
          push.insight?.roles ?? InsightRoleSchema.options,
          push.insight?.agentIds
        );
      },
      logger: this.logger,
    });
    this.insightScheduler.start();
  }

  /**
   * Resolve the token's login once so audit records name the human or bot behind
   * a call that carries no agent id. Best effort: an App installation token has
   * no user, and a failure only leaves the actor as "token".
   */
  private async resolveTokenLogin(): Promise<void> {
    try {
      const factory = this.di.resolve<GitHubRepositoryFactory>("GitHubRepositoryFactory");
      this.tokenLogin = (await factory.getOctokit().rest.users.getAuthenticated()).data.login;
      setTokenIdentity(this.tokenLogin);
    } catch (error) {
      this.logger.debug(
        `Token login not resolved; audit actor stays "token": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Handle internal events (e.g., cache invalidation)
   */
  private handleInternalEvent(event: ResourceEvent): void {
    // Invalidate cache for the affected resource
    if (event.resourceType && event.resourceId) {
      this.cache.invalidate(event.resourceType, event.resourceId);
      this.logger.debug(`Invalidated cache for ${event.resourceType}:${event.resourceId}`);
    }
  }

  /**
   * Rebuild the create-idempotency store from the audit log so duplicate
   * creates are still refused after a restart. Never fails startup.
   */
  private async hydrateIdempotency(): Promise<void> {
    const config = auditLogConfigFromEnv();
    if (!config.enabled || !config.path) {
      return;
    }
    try {
      const restored = await getIdempotencyStore().hydrateFromAuditLog(config.path);
      this.logger.info(`Restored ${countOf(restored, "idempotency key")} from the audit log`);
    } catch (error) {
      this.logger.warn("Could not hydrate idempotency keys from the audit log:", error);
    }
  }

  /**
   * Initialize sync service and perform initial sync
   */
  private async initializeSync(): Promise<void> {
    if (!SYNC_ENABLED) {
      this.logger.info("Sync is disabled, skipping initialization");
      return;
    }

    try {
      // Initialize sync service
      const factory = this.di.resolve<GitHubRepositoryFactory>("GitHubRepositoryFactory");
      this.syncService = new GitHubStateSyncService(factory, this.cache, this.persistence);

      // Perform initial sync with timeout
      this.logger.info("Starting initial GitHub state sync...");
      const syncResult = await this.syncService.performInitialSync(SYNC_TIMEOUT_MS);

      if (syncResult.success) {
        this.logger.info(
          `Initial sync completed successfully: ${syncResult.syncedResources} resources synced, ${syncResult.skippedResources} skipped in ${syncResult.duration}ms`
        );
      } else {
        this.logger.warn(`Initial sync completed with errors: ${syncResult.errors.join(", ")}`);
      }
    } catch (error) {
      this.logger.error("Failed to initialize sync service:", error);
      this.logger.warn("Continuing without sync - cache will be populated on demand");
    }
  }

  /**
   * Initialize the HTTP server (webhooks, events, health)
   */
  private async initializeHttpServer(): Promise<void> {
    if (
      !SSE_ENABLED &&
      !WEBHOOK_SECRET &&
      !MCP_HTTP_ENABLED &&
      !AGUI_ENABLED &&
      !DASHBOARD_ENABLED &&
      !A2A_ENABLED
    ) {
      this.logger.info(
        "HTTP features disabled (no SSE, webhook secret, remote MCP, AG-UI, dashboard or A2A), skipping HTTP server"
      );
      return;
    }

    // Built outside the try/catch below on purpose: an invalid auth config must
    // abort startup, not degrade to "continuing without HTTP server".
    // The shared token is read through getSecret() per request, so a rotated
    // SECRETS_DIR file takes effect without a restart.
    const inboundAuth = createInboundAuthenticator(
      {
        sharedToken: () => getSecret("EVENTS_AUTH_TOKEN"),
        allowUnauthenticated: EVENTS_ALLOW_UNAUTHENTICATED,
        oauth: OAUTH_ISSUER
          ? {
              issuer: OAUTH_ISSUER,
              audience: OAUTH_AUDIENCE,
              jwksUri: OAUTH_JWKS_URI || undefined,
              requiredScopes: OAUTH_REQUIRED_SCOPES.split(/\s+/).filter(Boolean),
              resourceUrl: OAUTH_RESOURCE_URL || undefined,
            }
          : undefined,
      },
      this.logger
    );

    // Also outside the try/catch: a wildcard HTTP_ALLOWED_ORIGINS combined
    // with credentials must abort startup.
    this.httpServer = new HttpServer(
      this.webhookHandler,
      this.subscriptionManager,
      this.eventStore,
      {
        port: HTTP_PORT,
        enableSSE: SSE_ENABLED,
        mcpServerFactory: MCP_HTTP_ENABLED ? (preset) => this.buildMcpServer(preset) : undefined,
        agui: AGUI_ENABLED ? this.buildAguiConfig() : undefined,
        dashboardApi: DASHBOARD_ENABLED ? createDashboardApi() : undefined,
        a2a: A2A_ENABLED ? this.buildA2aConfig() : undefined,
      },
      this.logger,
      undefined,
      inboundAuth
    );

    if (COPILOT_AGENT_ENABLED && WEBHOOK_SECRET) {
      this.unsubscribeCopilotSync = registerCopilotWebhookSync({
        copilot: getCopilotWorkerService(),
        repository: `${GITHUB_OWNER}/${GITHUB_REPO}`,
        logger: this.logger,
      });
    }

    // Projects v2 item webhooks name the issue/PR (owner/repo#N), not a node id.
    const repoFactory = this.di.resolve<GitHubRepositoryFactory>("GitHubRepositoryFactory");
    this.webhookHandler.setContentRefResolver(
      createContentRefResolver((query, variables) => repoFactory.graphql(query, variables))
    );
    // Merged / closed / reviewed PRs and finished checks refresh live state and are announced.
    this.unsubscribePoolSync = registerPoolWebhookSync({
      snapshots: this.di.resolve<ProjectSnapshotService>("ProjectSnapshotService"),
      logger: this.logger,
    });

    try {
      await this.httpServer.start();
      this.logger.info(`HTTP server started on port ${HTTP_PORT}`);
    } catch (error) {
      this.logger.error("Failed to start HTTP server:", error);
      this.logger.warn("Continuing without HTTP server - real-time events will not be available");
    }
  }

  /** A2A adapter over the task pool; a missing `A2A_PROJECT_ID` aborts startup. */
  private buildA2aConfig(): A2aConfig {
    return createA2aConfig(this.di.resolve<GitHubRepositoryFactory>("GitHubRepositoryFactory"), {
      projectId: A2A_PROJECT_ID,
      label: A2A_TASK_LABEL,
      publicUrl: A2A_PUBLIC_URL,
      host: HTTP_HOST,
      port: HTTP_PORT,
      version: PACKAGE_VERSION,
    });
  }

  /** AG-UI stream config: state from the shared snapshot service, tunables from env. */
  private buildAguiConfig(): AguiConfig {
    return {
      source: new DashboardStateService({
        insights: this.di.resolve<InsightService>("InsightService"),
        briefs: this.di.resolve<BriefService>("BriefService"),
        snapshots: this.di.resolve<ProjectSnapshotService>("ProjectSnapshotService"),
      }),
      defaultProjectId: PROJECT_ID || undefined,
      debounceMs: AGUI_DEBOUNCE_MS,
      refreshMs: AGUI_REFRESH_MS,
      keepAliveMs: AGUI_KEEPALIVE_MS,
      maxQueue: AGUI_MAX_QUEUE,
    };
  }

  /**
   * Graceful shutdown
   */
  private async shutdown(): Promise<void> {
    this.logger.info("Shutting down GitHub Project Manager server...");

    try {
      // Stop the agent auto-reclaim scheduler
      this.reclaimScheduler.stop();
      this.insightScheduler?.stop();
      this.unsubscribeCopilotSync?.();
      this.unsubscribePoolSync?.();
      setDomainEventPublisher(undefined);

      // Stop HTTP server
      if (this.httpServer) {
        await this.httpServer.stop();
        this.logger.info("HTTP server stopped");
      }

      // Close stdio transport
      if (this.stdioHandle) {
        await this.stdioHandle.close();
        this.logger.info("Stdio transport closed");
      }

      // Cleanup event store
      await this.eventStore.cleanup();
      this.logger.info("Event store cleaned up");

      // Cleanup persistence
      await this.persistence.cleanup();
      this.logger.info("Persistence cleaned up");

      // Close MCP server
      await this.server?.close();
      this.logger.info("MCP server closed");

      // Flush the audit log and pending spans last so everything the drained
      // in-flight calls produced is recorded.
      await this.audit.close();
      await shutdownTelemetry();
    } catch (error) {
      this.logger.error("Error during shutdown:", error);
    }
  }

  async run() {
    try {
      await initTelemetry(this.telemetryConfig);
      await this.hydrateIdempotency();
      void this.resolveTokenLogin();

      // Initialize sync service first
      await this.initializeSync();

      // Initialize HTTP server
      await this.initializeHttpServer();

      // Serve over stdio. `serveStdio` owns the transport and negotiates the
      // protocol revision per connection (including 2025-era clients), so the
      // hand-rolled version-mismatch handling this replaced is no longer needed.
      this.stdioHandle = serveStdio(() => this.createServer(), {
        onerror: (error) => this.logger.error("MCP transport error:", error),
      });

      // Register MCP sampling as zero-config AI fallback.
      // The calling agent (Claude, Codex, Pi) IS the LLM — no API keys needed.
      // Registered lazily: the client has not connected yet, so the fallback
      // counts as available only while the connected client declares sampling.
      // On a 2026-07-28 connection (no server-to-client requests) or a client
      // without sampling, an AI tool fails with a typed, actionable error.
      if (!this.aiFactory.isAIAvailable()) {
        const currentServer = () => this.server?.server;
        this.aiFactory.setSamplingProvider(createClientSamplingFn(currentServer), () =>
          clientSupportsSampling(currentServer)
        );
      }
      this.logger.info("MCP server connected over stdio");

      // Display configuration information if verbose mode is enabled
      if (CLI_OPTIONS.verbose) {
        process.stderr.write("GitHub Project Manager MCP server configuration:\n");
        process.stderr.write(`- Owner: ${GITHUB_OWNER}\n`);
        process.stderr.write(`- Repository: ${GITHUB_REPO}\n`);
        process.stderr.write(`- auth: ${this.authDescription}\n`);
        process.stderr.write(`- Environment file: ${CLI_OPTIONS.envFile || ".env (default)"}\n`);
        process.stderr.write(`- Sync enabled: ${SYNC_ENABLED}\n`);
        process.stderr.write(`- Cache directory: ${CACHE_DIRECTORY}\n`);
        process.stderr.write(`- HTTP port: ${HTTP_PORT}\n`);
        process.stderr.write(`- SSE enabled: ${SSE_ENABLED}\n`);
        process.stderr.write(
          `- Agent auto-reclaim: ${AGENT_RECLAIM_ENABLED ? `enabled (every ${AGENT_RECLAIM_INTERVAL_MS}ms, thresholds from the team policy)` : "disabled"}\n`
        );
      }

      process.stderr.write("GitHub Project Manager MCP server running on stdio\n");
    } catch (error) {
      this.logger.error("Failed to start server:", error);
      throw error;
    }
  }
}

// Export the server class for testing
export { GitHubProjectManagerServer };

try {
  const server = new GitHubProjectManagerServer();
  server.run().catch((error) => {
    process.stderr.write(`Failed to start server: ${redactSecretPatterns(String(error))}\n`);
    process.exit(1);
  });
} catch (error) {
  if (error instanceof Error) {
    process.stderr.write(`Error initializing server: ${redactSecretPatterns(error.message)}\n`);

    // Provide helpful instructions for common errors
    if (error instanceof GitHubAuthUnavailableError) {
      process.stderr.write("\nProvide GitHub credentials using one of these methods:\n");
      process.stderr.write("  - Run: mcp-github-project-manager auth login\n");
      process.stderr.write("  - Set the GITHUB_TOKEN environment variable\n");
      process.stderr.write("  - Use the --token command line argument\n");
      process.stderr.write("  - Mount a GITHUB_TOKEN file under SECRETS_DIR\n");
      process.stderr.write(
        "  - Configure a GitHub App (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_INSTALLATION_ID)\n"
      );
      process.stderr.write("  - Log in with the GitHub CLI: gh auth login\n");
    } else if (error.message.includes("GITHUB_OWNER") || error.message.includes("GITHUB_REPO")) {
      process.stderr.write("\nPlease provide the required GitHub repository information:\n");
      process.stderr.write("  - Set the GITHUB_OWNER and GITHUB_REPO environment variables\n");
      process.stderr.write("  - Use the --owner and --repo command line arguments\n");
      process.stderr.write(
        "\nExample: mcp-github-project-manager --owner=your_username --repo=your_repo\n"
      );
    }

    process.stderr.write("\nFor more information, run: mcp-github-project-manager --help\n");
  } else {
    process.stderr.write(`Unknown error: ${redactSecretPatterns(String(error))}\n`);
  }
  process.exit(1);
}
