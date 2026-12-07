import { generateText, Output } from "ai";
import type {
  AITask,
  EnhancedTaskGenerationConfig,
  FeatureRequirement,
  PRDDocument,
} from "../domain/ai-types";
import {
  type ContextQualityMetrics,
  type ContextualReferences,
  calculateCompletenessScore,
  type ImplementationGuidance,
  type TaskExecutionContext,
} from "../domain/task-context-schemas";
import {
  ENHANCED_CONTEXT_LEVEL,
  ENHANCED_TASK_GENERATION,
  INCLUDE_BUSINESS_CONTEXT,
  INCLUDE_IMPLEMENTATION_GUIDANCE,
  INCLUDE_TECHNICAL_CONTEXT,
} from "../env";
import { getLogger, type ILogger } from "../infrastructure/logger";
import { AIResponseCache } from "./ai/AIResponseCache";
import { AIServiceFactory } from "./ai/AIServiceFactory";
import { defaultPromptRegistry } from "./ai/prompts";
import {
  type BusinessContext,
  BusinessContextSchema,
  CONTEXT_GENERATION_CONFIGS,
  type GeneratedImplementationGuidance,
  type TechnicalContext,
  TechnicalContextSchema,
} from "./ai/prompts/ContextGenerationPrompts";
import {
  tokenBudgetManager as sharedTokenBudgetManager,
  TokenBudgetExceededError,
  type TokenBudgetManager,
} from "./ai/TokenBudgetManager";
import { TokenCounter } from "./ai/TokenCounter";
// Import new context generation services
import { CodeExampleGenerator } from "./context/CodeExampleGenerator";
import { ContextualReferenceGenerator } from "./context/ContextualReferenceGenerator";
import { DependencyContextGenerator } from "./context/DependencyContextGenerator";
import { InputSanitizer } from "./utils/InputSanitizer";
import { ContextQualityValidator } from "./validation/ContextQualityValidator";

/** Hit/miss counters for the AI generation calls of one context build. */
interface AICacheStats {
  calls: number;
  hits: number;
}

/** Process-wide cache shared by default across service instances. */
const sharedAIResponseCache = new AIResponseCache();

/** Stable identity string for a language model (string id or provider/modelId object). */
function describeModel(model: unknown): string {
  if (typeof model === "string") return model;
  if (model && typeof model === "object") {
    const provider = "provider" in model ? model.provider : undefined;
    const modelId = "modelId" in model ? model.modelId : undefined;
    return `${String(provider ?? "")}:${String(modelId ?? "")}`;
  }
  return "unknown";
}

/**
 * Service for generating comprehensive task context using AI and traceability.
 * AI generation calls go through an injected {@link AIResponseCache}; `metrics.cacheHit`
 * is true when every AI call of a context build was served from the cache.
 */
export class TaskContextGenerationService {
  private aiFactory: AIServiceFactory;
  private contextualRefGenerator: ContextualReferenceGenerator;
  private codeExampleGenerator: CodeExampleGenerator;
  private dependencyContextGenerator: DependencyContextGenerator;
  private qualityValidator: ContextQualityValidator;
  private readonly logger: ILogger;
  private readonly responseCache: AIResponseCache;
  private readonly tokenBudget: TokenBudgetManager;

  /**
   * @param aiFactory - AI service factory for model access. When omitted (DI mode),
   *   defaults to the global singleton via `AIServiceFactory.getInstance()`.
   * @param logger - Logger instance for diagnostics. When omitted, defaults to
   *   a prefixed console logger via `getLogger()`.
   * @param responseCache - Cache for AI generation results. When omitted, defaults to
   *   a process-wide shared instance (default TTL from AIResponseCache).
   * @param tokenBudget - Per-session AI token budget. When omitted, defaults to the
   *   process-wide manager. An exhausted budget makes AI generation return nothing
   *   (the traceability-only fallback) instead of throwing.
   */
  constructor(
    aiFactory?: AIServiceFactory,
    logger?: ILogger,
    responseCache?: AIResponseCache,
    tokenBudget?: TokenBudgetManager
  ) {
    this.aiFactory = aiFactory ?? AIServiceFactory.getInstance();
    this.contextualRefGenerator = new ContextualReferenceGenerator(this.aiFactory);
    this.codeExampleGenerator = new CodeExampleGenerator(this.aiFactory, logger);
    this.dependencyContextGenerator = new DependencyContextGenerator(this.aiFactory);
    this.qualityValidator = new ContextQualityValidator();
    this.logger = logger ?? getLogger("TaskContextGenerationService");
    this.responseCache = responseCache ?? sharedAIResponseCache;
    this.tokenBudget = tokenBudget ?? sharedTokenBudgetManager;
  }

  /**
   * Generate comprehensive context for a task with quality validation
   */
  async generateTaskContext(
    task: AITask,
    prd: PRDDocument | string,
    config: EnhancedTaskGenerationConfig,
    allTasks?: AITask[],
    features?: FeatureRequirement[]
  ): Promise<{ context: TaskExecutionContext; metrics: ContextQualityMetrics }> {
    const startTime = Date.now();
    let estimatedTokens = 0;
    const errors: string[] = [];
    const warnings: string[] = [];

    try {
      const prdContent = typeof prd === "string" ? prd : JSON.stringify(prd, null, 2);

      // Start with traceability-based context (always available)
      const traceabilityContext = await this.generateTraceabilityContext(task, prd);

      // Add AI-enhanced context if enabled and available
      let aiEnhancedContext = {};
      let aiEnhanced = false;
      let cacheHit = false;

      if (config.enableEnhancedGeneration && this.aiFactory.getBestAvailableModel()) {
        try {
          const aiResult = await this.generateAIEnhancedContext(
            task,
            prdContent,
            config,
            allTasks,
            features
          );
          aiEnhancedContext = aiResult.context;
          estimatedTokens = aiResult.estimatedTokens;
          cacheHit = aiResult.cacheHit;
          aiEnhanced = true;
        } catch (error) {
          errors.push(
            `AI enhancement failed: ${error instanceof Error ? error.message : "Unknown error"}`
          );
          warnings.push("Falling back to traceability-based context only");
        }
      }

      // Merge contexts with AI enhancement taking precedence
      const context = this.mergeContexts(traceabilityContext, aiEnhancedContext);

      // Calculate generation time
      const generationTime = (Date.now() - startTime) / 1000;

      // Create quality metrics
      const metrics: ContextQualityMetrics = {
        completenessScore: this.calculateContextCompleteness(context),
        generationTime,
        estimatedTokens,
        cacheHit,
        aiEnhanced,
        errors,
        warnings,
      };

      return { context, metrics };
    } catch (error) {
      errors.push(
        `Context generation failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );

      // Fallback to minimal context
      const fallbackContext = await this.generateTraceabilityContext(task, prd);
      const generationTime = (Date.now() - startTime) / 1000;

      const metrics: ContextQualityMetrics = {
        completenessScore: this.calculateContextCompleteness(fallbackContext),
        generationTime,
        estimatedTokens: 0,
        cacheHit: false,
        aiEnhanced: false,
        errors,
        warnings: ["Using fallback context due to errors"],
      };

      return { context: fallbackContext, metrics };
    }
  }

  /**
   * Generate context from traceability system (default, always available)
   */
  private async generateTraceabilityContext(
    task: AITask,
    prd: PRDDocument | string
  ): Promise<TaskExecutionContext> {
    try {
      // Create basic context from traceability information
      const prdObj =
        typeof prd === "object"
          ? prd
          : {
              objectives: ["Deliver high-quality software solution"],
              title: "Project Requirements",
            };

      return {
        businessObjective: `Supports project objective: ${prdObj.objectives?.[0] || "Deliver software solution"}`,
        userImpact: `Contributes to overall user experience and system functionality`,
        successMetrics: [
          "Task completed according to acceptance criteria",
          "Code review approved",
          "Tests passing",
        ],

        parentFeature: {
          id: task.sourcePRD || "unknown",
          title: "Related Feature",
          description: "Feature containing this task",
          userStories: ["As a user, I want this functionality to work correctly"],
          businessValue: "Provides essential system functionality",
        },

        technicalConstraints: [
          "Follow existing code patterns",
          "Maintain system performance",
          "Ensure security standards",
        ],
        architecturalDecisions: [
          "Use established architecture patterns",
          "Follow team coding standards",
        ],
        integrationPoints: ["Integrate with existing system components"],
        dataRequirements: ["Use existing data models where applicable"],

        prdContextSummary: {
          relevantObjectives: prdObj.objectives || ["Deliver software solution"],
          relevantRequirements: ["Implement according to specifications"],
          scopeConstraints: ["Stay within defined project scope"],
        },
      };
    } catch (error) {
      this.logger.error("Error generating traceability context", error);
      return this.getMinimalContext(task);
    }
  }

  /**
   * Generate AI-enhanced context with all new features
   */
  private async generateAIEnhancedContext(
    task: AITask,
    prdContent: string,
    config: EnhancedTaskGenerationConfig,
    allTasks?: AITask[],
    features?: FeatureRequirement[]
  ): Promise<{
    context: Partial<TaskExecutionContext>;
    estimatedTokens: number;
    cacheHit: boolean;
  }> {
    const enhancedContext: Partial<TaskExecutionContext> = {};
    let totalTokens = 0;
    const stats: AICacheStats = { calls: 0, hits: 0 };

    try {
      // FR-1: Generate business context if enabled
      if (config.includeBusinessContext) {
        const businessContext = await this.generateBusinessContext(task, prdContent, stats);
        if (businessContext) {
          enhancedContext.businessObjective = businessContext.businessObjective;
          enhancedContext.userImpact = businessContext.userImpact;
          enhancedContext.successMetrics = businessContext.successMetrics;
          totalTokens += TokenCounter.estimateFromObject(businessContext);
        }
      }

      // FR-2: Generate technical context if enabled
      let technicalContext: TechnicalContext | null = null;
      if (config.includeTechnicalContext) {
        technicalContext = await this.generateTechnicalContext(task, prdContent, stats);
        if (technicalContext) {
          // Every field here comes from an LLM response, so a partial object is
          // routine rather than exceptional. Mapping unguarded threw
          // "Cannot read properties of undefined (reading 'map')" and took down
          // the whole context generation for a merely incomplete answer.
          enhancedContext.technicalConstraints = technicalContext.technicalConstraints ?? [];
          enhancedContext.architecturalDecisions = (
            technicalContext.architecturalDecisions ?? []
          ).map((ad) => ad?.decision);
          enhancedContext.integrationPoints = (technicalContext.integrationPoints ?? []).map(
            (ip) => ip?.description
          );
          enhancedContext.dataRequirements = (technicalContext.dataRequirements ?? []).map(
            (dr) => dr?.description
          );
          totalTokens += TokenCounter.estimateFromObject(technicalContext);
        }
      }

      // FR-3: Generate implementation guidance if enabled
      if (config.includeImplementationGuidance) {
        const guidance = await this.generateImplementationGuidance(
          task,
          enhancedContext,
          technicalContext,
          stats
        );
        if (guidance) {
          enhancedContext.implementationGuidance = guidance;
          totalTokens += TokenCounter.estimateFromObject(guidance);
        }
      }

      // FR-4: Generate contextual references (NEW!)
      const contextualRefs = await this.contextualRefGenerator.generateReferences(
        task,
        prdContent,
        features
      );
      if (contextualRefs) {
        enhancedContext.contextualReferences = contextualRefs;
        totalTokens += TokenCounter.estimateFromObject(contextualRefs);
      }

      // FR-4b: Merge generated code examples into the contextual references.
      // Same gates as the guidance generator (config switch + an AI model);
      // CodeExampleGenerator itself logs and falls back on AI errors.
      if (config.includeImplementationGuidance && this.aiFactory.getBestAvailableModel()) {
        const examples = await this.codeExampleGenerator.generateExamples(
          task,
          technicalContext ?? undefined,
          3
        );
        const merged = this.mergeCodeExamples(enhancedContext.contextualReferences, examples);
        if (
          merged.codeExamples.length >
          (enhancedContext.contextualReferences?.codeExamples.length ?? 0)
        ) {
          enhancedContext.contextualReferences = merged;
          totalTokens += TokenCounter.estimateFromObject(examples);
        }
      }

      // FR-5: Generate enhanced acceptance criteria (integration)
      // Note: This is handled in the task generation pipeline

      // FR-6: Generate dependency context (NEW!)
      if (allTasks && task.dependencies && task.dependencies.length > 0) {
        const depContext = await this.dependencyContextGenerator.generateDependencyContext(
          task,
          allTasks,
          task.dependencies
        );
        if (depContext) {
          enhancedContext.dependencyContext = depContext;
          totalTokens += TokenCounter.estimateFromObject(depContext);
        }
      }

      return {
        context: enhancedContext,
        estimatedTokens: totalTokens,
        cacheHit: stats.calls > 0 && stats.hits === stats.calls,
      };
    } catch (error) {
      this.logger.error("Error generating AI-enhanced context", error);
      return { context: {}, estimatedTokens: totalTokens, cacheHit: false };
    }
  }

  /**
   * Run an AI object generation through the response cache and the session token
   * budget. The cache key covers every prompt-affecting input (kind, system prompt,
   * prompt, sampling settings) plus the model identity. Cache hits consume no
   * budget. Only successful results are stored; a throwing `produce` propagates,
   * releases its reservation and leaves the cache untouched. Returns null (after a
   * warning) when the session budget cannot cover the call.
   */
  private async generateCachedObject<T>(
    request: {
      kind: string;
      system: string;
      prompt: string;
      maxOutputTokens?: number;
      temperature?: number;
    },
    model: unknown,
    stats: AICacheStats | undefined,
    produce: () => Promise<{ value: T; usage?: unknown }>
  ): Promise<T | null> {
    const modelId = describeModel(model);
    const content = JSON.stringify(request);
    const cached = this.responseCache.get(content, modelId);
    if (stats) stats.calls += 1;
    if (cached.hit) {
      if (stats) stats.hits += 1;
      return cached.response as T;
    }

    const estimated =
      TokenCounter.estimate(request.system) +
      TokenCounter.estimate(request.prompt) +
      (request.maxOutputTokens ?? 0);
    let sessionId: string | undefined;
    try {
      sessionId = this.tokenBudget.reserve(undefined, estimated);
    } catch (error) {
      if (error instanceof TokenBudgetExceededError) {
        this.logger.warn(
          `AI token budget exhausted; skipping ${request.kind} generation: ${error.message}`
        );
        return null;
      }
      throw error;
    }

    let produced: { value: T; usage?: unknown };
    try {
      produced = await produce();
    } catch (error) {
      this.tokenBudget.release(sessionId, estimated);
      throw error;
    }
    this.tokenBudget.commit(sessionId, produced.usage, estimated);
    // Responses are plain JSON; round-trip so later mutation of the returned
    // object cannot corrupt the cached copy.
    this.responseCache.set(content, JSON.parse(JSON.stringify(produced.value)), modelId);
    return produced.value;
  }

  /**
   * Generate business context using AI
   */
  private async generateBusinessContext(
    task: AITask,
    prdContent: string,
    stats?: AICacheStats
  ): Promise<BusinessContext | null> {
    try {
      const model = this.aiFactory.getBestAvailableModel();
      if (!model) return null;

      const config = CONTEXT_GENERATION_CONFIGS.businessContext;
      const system = defaultPromptRegistry.render(config.systemPromptId);
      const prompt = defaultPromptRegistry.render(config.userPromptId, {
        prdContent: InputSanitizer.sanitizePRDContent(prdContent),
        taskTitle: InputSanitizer.sanitizeTaskContent(task.title),
        taskDescription: InputSanitizer.sanitizeTaskContent(task.description),
        taskPriority: String(task.priority),
      });

      const object = await this.generateCachedObject(
        {
          kind: "businessContext",
          system,
          prompt,
          maxOutputTokens: config.maxTokens,
          temperature: config.temperature,
        },
        model,
        stats,
        async () => {
          const result = await generateText({
            model,
            instructions: system,
            prompt,
            output: Output.object({ schema: BusinessContextSchema }),
            maxOutputTokens: config.maxTokens,
            temperature: config.temperature,
          });
          return { value: result.output, usage: result.usage };
        }
      );

      return object;
    } catch (error) {
      this.logger.error("Error generating business context", error);
      return null;
    }
  }

  /**
   * Generate technical context using AI
   */
  private async generateTechnicalContext(
    task: AITask,
    prdContent: string,
    stats?: AICacheStats
  ): Promise<TechnicalContext | null> {
    try {
      const model = this.aiFactory.getBestAvailableModel();
      if (!model) return null;

      const config = CONTEXT_GENERATION_CONFIGS.technicalContext;
      const system = defaultPromptRegistry.render(config.systemPromptId);
      const prompt = defaultPromptRegistry.render(config.userPromptId, {
        prdContent: InputSanitizer.sanitizePRDContent(prdContent),
        taskTitle: InputSanitizer.sanitizeTaskContent(task.title),
        taskDescription: InputSanitizer.sanitizeTaskContent(task.description),
        taskComplexity: String(task.complexity),
      });

      const object = await this.generateCachedObject(
        {
          kind: "technicalContext",
          system,
          prompt,
          maxOutputTokens: config.maxTokens,
          temperature: config.temperature,
        },
        model,
        stats,
        async () => {
          const result = await generateText({
            model,
            instructions: system,
            prompt,
            output: Output.object({ schema: TechnicalContextSchema }),
            maxOutputTokens: config.maxTokens,
            temperature: config.temperature,
          });
          return { value: result.output, usage: result.usage };
        }
      );

      return object;
    } catch (error) {
      this.logger.error("Error generating technical context", error);
      return null;
    }
  }

  /**
   * Generate implementation guidance using AI
   */
  async generateImplementationGuidance(
    task: AITask,
    businessContext?: Partial<TaskExecutionContext> | BusinessContext | null,
    technicalContext?: TechnicalContext | null,
    stats?: AICacheStats
  ): Promise<ImplementationGuidance | null> {
    try {
      const model = this.aiFactory.getBestAvailableModel();
      if (!model) {
        // Return basic guidance without AI
        return {
          recommendedApproach: `Implement ${task.title} following best practices`,
          implementationSteps: [
            "Review requirements and acceptance criteria",
            "Design the solution architecture",
            "Implement core functionality",
            "Write comprehensive tests",
            "Review and refactor code",
            "Document the implementation",
          ],
          technicalConsiderations: ["Follow coding standards", "Ensure proper error handling"],
          commonPitfalls: ["Not handling edge cases", "Insufficient testing"],
          testingStrategy: "Write unit tests for all functionality",
          recommendedTools: [],
          codeQualityStandards: ["Follow linting rules", "Maintain test coverage"],
          performanceConsiderations: ["Optimize for performance"],
          securityConsiderations: ["Follow security best practices"],
        };
      }

      const config = CONTEXT_GENERATION_CONFIGS.implementationGuidance;
      const system = defaultPromptRegistry.render(config.systemPromptId);
      const prompt = defaultPromptRegistry.render(config.userPromptId, {
        taskTitle: InputSanitizer.sanitizeTaskContent(task.title),
        taskDescription: InputSanitizer.sanitizeTaskContent(task.description),
        taskComplexity: String(task.complexity),
        taskPriority: String(task.priority),
        businessContext: businessContext
          ? JSON.stringify(businessContext, null, 2)
          : "Not available",
        technicalContext: technicalContext
          ? JSON.stringify(technicalContext, null, 2)
          : "Not available",
      });

      const object = await this.generateCachedObject(
        {
          kind: "implementationGuidance",
          system,
          prompt,
          maxOutputTokens: config.maxTokens,
          temperature: config.temperature,
        },
        model,
        stats,
        async () => {
          const result = await generateText({
            model,
            instructions: system,
            prompt,
            output: Output.object({ schema: config.schema }),
            maxOutputTokens: config.maxTokens,
            temperature: config.temperature,
          });
          return { value: result.output, usage: result.usage };
        }
      );

      if (!object) return null;
      // Merge with code examples
      return this.transformImplementationGuidance(object);
    } catch (error) {
      this.logger.error("Error generating implementation guidance", error);
      return null;
    }
  }

  /**
   * Merge code examples into contextual references, dropping duplicates
   * (same language and snippet).
   */
  private mergeCodeExamples(
    references: ContextualReferences | undefined,
    examples: ContextualReferences["codeExamples"]
  ): ContextualReferences {
    const base: ContextualReferences = references ?? {
      prdSections: [],
      relatedFeatures: [],
      technicalSpecs: [],
      codeExamples: [],
      externalReferences: [],
    };
    const seen = new Set(base.codeExamples.map((e) => `${e.language}\n${e.snippet}`));
    const added = examples.filter((e) => {
      const key = `${e.language}\n${e.snippet}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ...base, codeExamples: [...base.codeExamples, ...added] };
  }

  /**
   * Transform AI implementation guidance to our format
   */
  private transformImplementationGuidance(
    aiGuidance: GeneratedImplementationGuidance
  ): ImplementationGuidance {
    return {
      recommendedApproach: aiGuidance.recommendedApproach,
      implementationSteps: aiGuidance.implementationSteps.map((step) => step.description),
      technicalConsiderations: aiGuidance.technicalConsiderations,
      commonPitfalls: aiGuidance.commonPitfalls.map((pitfall) => pitfall.pitfall),
      testingStrategy: aiGuidance.testingStrategy?.approach || "Standard testing approach",
      recommendedTools: aiGuidance.bestPractices?.map((bp) => bp.practice) || [],
      codeQualityStandards: aiGuidance.qualityAssurance || [],
      performanceConsiderations: aiGuidance.performanceOptimization || [],
      securityConsiderations: [],
    };
  }

  /**
   * Merge traceability and AI contexts
   */
  private mergeContexts(
    traceabilityContext: TaskExecutionContext,
    aiContext: Partial<TaskExecutionContext>
  ): TaskExecutionContext {
    return {
      ...traceabilityContext,
      ...aiContext,
      // Merge arrays intelligently
      successMetrics: [
        ...(aiContext.successMetrics || []),
        ...traceabilityContext.successMetrics,
      ].filter((metric, index, arr) => arr.indexOf(metric) === index),

      technicalConstraints: [
        ...(aiContext.technicalConstraints || []),
        ...traceabilityContext.technicalConstraints,
      ].filter((constraint, index, arr) => arr.indexOf(constraint) === index),
    };
  }

  /**
   * Calculate context completeness score
   */
  private calculateContextCompleteness(context: Partial<TaskExecutionContext>): number {
    return calculateCompletenessScore(context);
  }

  /**
   * Get minimal context as fallback
   */
  private getMinimalContext(task: AITask): TaskExecutionContext {
    return {
      businessObjective: "Complete assigned development task",
      userImpact: "Contributes to overall system functionality",
      successMetrics: ["Task completed", "Tests passing", "Code reviewed"],

      parentFeature: {
        id: "unknown",
        title: "Development Task",
        description: task.description,
        userStories: ["As a developer, I need to complete this task"],
        businessValue: "Maintains system functionality",
      },

      technicalConstraints: ["Follow coding standards"],
      architecturalDecisions: ["Use existing patterns"],
      integrationPoints: ["Standard system integration"],
      dataRequirements: ["Use appropriate data structures"],

      prdContextSummary: {
        relevantObjectives: ["Complete development work"],
        relevantRequirements: ["Implement as specified"],
        scopeConstraints: ["Stay within task scope"],
      },
    };
  }

  /**
   * Validate context quality and generate report
   */
  validateContextQuality(
    task: AITask,
    context: TaskExecutionContext,
    metrics: ContextQualityMetrics
  ) {
    return this.qualityValidator.generateQualityReport(task, context, metrics);
  }

  /**
   * Check if AI context generation is available
   */
  isAIContextAvailable(): boolean {
    return ENHANCED_TASK_GENERATION && !!this.aiFactory.getBestAvailableModel();
  }

  /**
   * Get context generation configuration from environment
   */
  getDefaultContextConfig(): EnhancedTaskGenerationConfig {
    return {
      enableEnhancedGeneration: ENHANCED_TASK_GENERATION,
      createTraceabilityMatrix: true,
      generateUseCases: true,
      createLifecycleTracking: true,
      contextLevel: ENHANCED_CONTEXT_LEVEL as "minimal" | "standard" | "full",
      includeBusinessContext: INCLUDE_BUSINESS_CONTEXT,
      includeTechnicalContext: INCLUDE_TECHNICAL_CONTEXT,
      includeImplementationGuidance: INCLUDE_IMPLEMENTATION_GUIDANCE,
      enforceTraceability: true,
      requireBusinessJustification: INCLUDE_BUSINESS_CONTEXT,
      trackRequirementCoverage: true,
    };
  }
}
