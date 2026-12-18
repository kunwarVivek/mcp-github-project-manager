import { v4 as uuidv4 } from "uuid";
import {
  DependencyGraph,
  type DetectedDependency,
  type GraphAnalysisResult,
} from "../analysis/DependencyGraph";
import {
  type CalibrationReport,
  type EffortEstimate,
  EstimationCalibrator,
} from "../analysis/EstimationCalibrator";
import type {
  EnhancedAITask,
  EnhancedTaskGenerationConfig,
  EnhancedTaskGenerationParams,
} from "../domain/ai-types";
import {
  type AcceptanceCriteria,
  type AITask,
  type ConfidenceConfig,
  DEFAULT_CONFIDENCE_CONFIG,
  type PRDDocument,
  type PRDSummary,
  type SectionConfidence,
  type SubTask,
  type TaskComplexity,
  type TaskDependency,
  TaskStatus,
  type TraceabilityMatrix,
} from "../domain/ai-types";
import type { EnhancedAcceptanceCriteria } from "../domain/task-context-schemas";
import {
  AUTO_CREATE_LIFECYCLE,
  AUTO_CREATE_TRACEABILITY,
  AUTO_EFFORT_ESTIMATION,
  AUTO_GENERATE_USE_CASES,
  ENHANCED_CONTEXT_LEVEL,
  ENHANCED_TASK_GENERATION,
  INCLUDE_BUSINESS_CONTEXT,
  INCLUDE_IMPLEMENTATION_GUIDANCE,
  INCLUDE_TECHNICAL_CONTEXT,
  MAX_SUBTASK_DEPTH,
  MAX_TASKS_PER_PRD,
} from "../env";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import { AITaskProcessor } from "./ai/AITaskProcessor";
import type { CalibrationSource } from "./ai/CalibrationLedger";
import { ConfidenceScorer } from "./ai/ConfidenceScorer";
import { markDegraded } from "./ai/context/response-meta";
import {
  tokenBudgetManager as sharedTokenBudgetManager,
  TokenBudgetExceededError,
  type TokenBudgetManager,
} from "./ai/TokenBudgetManager";
import { TokenCounter } from "./ai/TokenCounter";
import { RequirementsTraceabilityService } from "./RequirementsTraceabilityService";
import { TaskContextGenerationService } from "./TaskContextGenerationService";
import { InputSanitizer } from "./utils/InputSanitizer";
import { safeCall } from "./utils/safeCall";

/** Output-token allowance added to the input estimate when reserving budget for one AI call. */
const AI_OUTPUT_TOKEN_ALLOWANCE = 2000;

/**
 * Task with effort estimate and dependency analysis
 */
export interface EnhancedTaskWithEstimate extends EnhancedAITask {
  effortEstimate: EffortEstimate;
  detectedDependencies: DetectedDependency[];
  taskConfidence: SectionConfidence;
}

/**
 * Task generation result with analysis
 */
export interface TaskGenerationResult {
  tasks: EnhancedTaskWithEstimate[];
  graphAnalysis: GraphAnalysisResult;
  overallConfidence: { score: number; tier: "high" | "medium" | "low" };
  lowConfidenceTasks: EnhancedTaskWithEstimate[];
  estimationStats: {
    totalPoints: number;
    averageConfidence: number;
    calibrated: boolean;
    /** The calibration behind the estimates: the factor and samples, or the caveat */
    calibration: CalibrationReport;
  };
}

/**
 * Service for generating and managing AI-powered tasks
 */
export class TaskGenerationService {
  private aiProcessor: AITaskProcessor;
  private traceabilityService: RequirementsTraceabilityService;
  private contextGenerationService: TaskContextGenerationService;
  private dependencyGraph: DependencyGraph;
  private readonly calibration: CalibrationSource | undefined;
  private readonly logger: ILogger;
  private readonly tokenBudget: TokenBudgetManager;

  /**
   * @param aiFactory - AI service factory for model access. When omitted (DI mode),
   *   defaults to the global singleton via `AIServiceFactory.getInstance()`.
   *   Passed through to `AITaskProcessor` and `TaskContextGenerationService`.
   * @param logger - Logger instance for diagnostics. When omitted, defaults to
   *   a prefixed console logger via `getLogger()`.
   * @param tokenBudget - Per-session AI token budget (default: process-wide manager).
   * @param calibration - The repository's estimate-vs-actual history; estimates are
   *   uncalibrated (and say so) without it.
   */
  constructor(
    aiFactory?: AIServiceFactory,
    logger?: ILogger,
    tokenBudget?: TokenBudgetManager,
    calibration?: CalibrationSource
  ) {
    this.aiProcessor = new AITaskProcessor(aiFactory);
    this.traceabilityService = new RequirementsTraceabilityService();
    this.contextGenerationService = new TaskContextGenerationService(
      aiFactory,
      undefined,
      undefined,
      tokenBudget
    );
    this.dependencyGraph = new DependencyGraph();
    this.calibration = calibration;
    this.logger = logger ?? getLogger("TaskGenerationService");
    this.tokenBudget = tokenBudget ?? sharedTokenBudgetManager;
  }

  /**
   * Run one AI call under the session token budget: reserve an estimate first,
   * commit the estimated actual afterwards (AITaskProcessor does not surface
   * provider usage), release on failure. When the budget is exhausted the optional
   * `fallback` result is returned with a warning; without a fallback the typed
   * TokenBudgetExceededError propagates because there is nothing to degrade to.
   */
  private async withTokenBudget<T>(
    kind: string,
    input: unknown,
    call: () => Promise<T>,
    fallback?: () => T
  ): Promise<T> {
    const inputTokens = TokenCounter.estimateFromObject(input);
    const reserved = inputTokens + AI_OUTPUT_TOKEN_ALLOWANCE;
    let sessionId: string | undefined;
    try {
      sessionId = this.tokenBudget.reserve(undefined, reserved);
    } catch (error) {
      if (fallback && error instanceof TokenBudgetExceededError) {
        this.logger.warn(`AI token budget exhausted; using fallback for ${kind}: ${error.message}`);
        markDegraded(`AI token budget exhausted: ${kind} skipped`);
        return fallback();
      }
      throw error;
    }
    try {
      const result = await call();
      this.tokenBudget.commit(
        sessionId,
        inputTokens + TokenCounter.estimateFromObject(result),
        reserved
      );
      return result;
    } catch (error) {
      this.tokenBudget.release(sessionId, reserved);
      throw error;
    }
  }

  /**
   * Get default enhanced task generation configuration from environment
   */
  private getDefaultEnhancedConfig(): EnhancedTaskGenerationConfig {
    return {
      enableEnhancedGeneration: ENHANCED_TASK_GENERATION,
      createTraceabilityMatrix: AUTO_CREATE_TRACEABILITY,
      generateUseCases: AUTO_GENERATE_USE_CASES,
      createLifecycleTracking: AUTO_CREATE_LIFECYCLE,
      contextLevel: ENHANCED_CONTEXT_LEVEL as "minimal" | "standard" | "full",
      includeBusinessContext: INCLUDE_BUSINESS_CONTEXT,
      includeTechnicalContext: INCLUDE_TECHNICAL_CONTEXT,
      includeImplementationGuidance: INCLUDE_IMPLEMENTATION_GUIDANCE,
      enforceTraceability: AUTO_CREATE_TRACEABILITY,
      requireBusinessJustification: INCLUDE_BUSINESS_CONTEXT,
      trackRequirementCoverage: AUTO_CREATE_TRACEABILITY,
    };
  }

  /**
   * Generate enhanced task list from PRD with full traceability and context
   */
  async generateEnhancedTasksFromPRD(
    params: EnhancedTaskGenerationParams
  ): Promise<EnhancedAITask[]> {
    const config = { ...this.getDefaultEnhancedConfig(), ...params.enhancedConfig };

    if (!config.enableEnhancedGeneration) {
      // Fall back to basic task generation
      const basicTasks = await this.generateBasicTasksFromPRD(params);
      return basicTasks.map((task) => ({ ...task }) as EnhancedAITask);
    }

    return safeCall(async () => {
      let prdContent =
        typeof params.prd === "string" ? params.prd : JSON.stringify(params.prd, null, 2);
      prdContent = InputSanitizer.sanitizePRDContent(prdContent);

      // Generate basic tasks first
      const basicTasks = await this.generateBasicTasksFromPRD(params);

      // Create traceability matrix if enabled
      let traceabilityMatrix: TraceabilityMatrix | undefined;
      if (config.createTraceabilityMatrix) {
        // Summarise the PRD content for traceability
        const prdSummary: PRDSummary = {
          id: params.projectId || `prd-${Date.now()}`,
          title: "Generated PRD",
          overview: prdContent.substring(0, 500),
          objectives: params.businessObjectives || ["Deliver high-quality software solution"],
          successMetrics: ["User satisfaction > 90%"],
          features: [],
          author: "system",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          aiGenerated: true,
          aiMetadata: {
            generatedBy: "enhanced-task-generation",
            generatedAt: new Date().toISOString(),
            prompt: "Enhanced task generation from PRD",
            confidence: 0.8,
            version: "1.0.0",
          },
        };

        traceabilityMatrix = this.traceabilityService.createTraceabilityMatrix(
          params.projectId || "enhanced-project",
          prdSummary,
          [], // Features will be extracted
          basicTasks
        );
      }

      // Enhance tasks with context generation
      const enhancedTasks = await this.enhanceTasksWithContext(
        basicTasks,
        prdContent,
        config,
        traceabilityMatrix
      );

      return enhancedTasks;
    });
  }

  /**
   * Generate comprehensive task list from PRD (legacy method - now uses enhanced generation by default)
   */
  async generateTasksFromPRD(params: {
    prd: PRDDocument | string;
    maxTasks?: number;
    includeSubtasks?: boolean;
    autoEstimate?: boolean;
    autoPrioritize?: boolean;
    /** Skills the team has; reaches the generation prompt. */
    teamSkills?: string[];
    /** Maximum complexity (1-10) of one task: in the prompt, and tasks above it are dropped. */
    targetComplexity?: number;
  }): Promise<AITask[]> {
    // Check if enhanced generation is enabled by default
    if (ENHANCED_TASK_GENERATION) {
      const enhancedParams: EnhancedTaskGenerationParams = {
        ...params,
        enhancedConfig: this.getDefaultEnhancedConfig(),
      };
      const enhancedTasks = await this.generateEnhancedTasksFromPRD(enhancedParams);
      return enhancedTasks as AITask[]; // Return as basic tasks for backward compatibility
    }

    // Fall back to basic generation
    return this.generateBasicTasksFromPRD(params);
  }

  /**
   * Generate basic task list from PRD (without enhanced features)
   */
  async generateBasicTasksFromPRD(params: {
    prd: PRDDocument | string;
    maxTasks?: number;
    includeSubtasks?: boolean;
    autoEstimate?: boolean;
    autoPrioritize?: boolean;
    /** Skills the team has; reaches the generation prompt. */
    teamSkills?: string[];
    /** Maximum complexity (1-10) of one task: in the prompt, and tasks above it are dropped. */
    targetComplexity?: number;
  }): Promise<AITask[]> {
    return safeCall(async () => {
      let prdContent =
        typeof params.prd === "string" ? params.prd : JSON.stringify(params.prd, null, 2);
      prdContent = InputSanitizer.sanitizePRDContent(prdContent);

      // Generate initial tasks using AI
      let tasks = await this.withTokenBudget("task generation", prdContent, () =>
        this.aiProcessor.generateTasksFromPRD({
          prdContent,
          maxTasks: params.maxTasks || MAX_TASKS_PER_PRD,
          includeSubtasks: params.includeSubtasks ?? true,
          autoEstimate: params.autoEstimate ?? AUTO_EFFORT_ESTIMATION,
          teamSkills: params.teamSkills,
          targetComplexity: params.targetComplexity,
        })
      );

      const target = params.targetComplexity;
      if (target !== undefined) {
        const within = tasks.filter((task) => task.complexity <= target);
        if (within.length < tasks.length) {
          this.logger.warn(
            `Dropped ${tasks.length - within.length} generated task(s) above target complexity ${target}`
          );
        }
        tasks = within;
      }

      const cap = params.maxTasks || MAX_TASKS_PER_PRD;
      if (tasks.length > cap) {
        markDegraded(`generated ${tasks.length} tasks; kept the first ${cap} (maxTasks)`);
        tasks = tasks.slice(0, cap);
      }

      // Auto-prioritize if requested
      if (params.autoPrioritize) {
        tasks = await this.prioritizeTaskList({
          tasks,
          projectGoals:
            typeof params.prd === "object" ? params.prd.objectives.join(", ") : undefined,
        });
      }

      // The model's dependencies are kept; only edges that cannot hold are dropped.
      tasks = await this.validateTaskDependencies(tasks);

      // Ensure all tasks have required metadata
      return tasks.map((task) => this.enrichTaskMetadata(task, params.prd));
    });
  }

  /**
   * Enhance tasks with comprehensive context
   */
  private async enhanceTasksWithContext(
    basicTasks: AITask[],
    prdContent: string,
    config: EnhancedTaskGenerationConfig,
    traceabilityMatrix?: TraceabilityMatrix
  ): Promise<EnhancedAITask[]> {
    const enhancedTasks: EnhancedAITask[] = [];

    for (const task of basicTasks) {
      try {
        // Start with traceability-enhanced task if available
        let enhancedTask: EnhancedAITask;
        if (config.createTraceabilityMatrix && traceabilityMatrix) {
          const traceabilityTask = traceabilityMatrix.tasks.find((t) => t.id === task.id);
          enhancedTask = traceabilityTask || ({ ...task } as EnhancedAITask);
        } else {
          enhancedTask = { ...task } as EnhancedAITask;
        }

        // Generate comprehensive context
        const { context: executionContext } =
          await this.contextGenerationService.generateTaskContext(task, prdContent, config);

        // Add execution context to the task
        enhancedTask.executionContext = executionContext;

        // Implementation guidance was already generated (once) inside the context
        // when enabled; reuse it rather than paying for a second call.
        if (config.includeImplementationGuidance && executionContext.implementationGuidance) {
          enhancedTask.implementationGuidance = executionContext.implementationGuidance;
        }

        // Enhance acceptance criteria
        enhancedTask.enhancedAcceptanceCriteria = this.enhanceAcceptanceCriteria(
          task.acceptanceCriteria
        );

        enhancedTasks.push(enhancedTask);
      } catch {
        // Fallback to basic enhanced task
        enhancedTasks.push({ ...task } as EnhancedAITask);
      }
    }

    return enhancedTasks;
  }

  /**
   * Enhance basic acceptance criteria with additional details
   */
  private enhanceAcceptanceCriteria(
    basicCriteria: AcceptanceCriteria[]
  ): EnhancedAcceptanceCriteria {
    return {
      criteria: basicCriteria.map((criterion, index) => ({
        id: criterion.id || `ac-${index + 1}`,
        category: "functional" as const,
        description: criterion.description,
        verificationMethod: "manual_test" as const,
        verificationDetails: `Verify that: ${criterion.description}`,
        priority: "must_have" as const,
        acceptanceThreshold: `Passes: ${criterion.description}`,
      })),
    };
  }

  /**
   * Generate tasks from natural language description
   */
  async generateTasksFromDescription(params: {
    description: string;
    projectType?: string;
    maxTasks?: number;
    complexity?: "low" | "medium" | "high";
  }): Promise<AITask[]> {
    return safeCall(async () => {
      // Create a minimal PRD-like structure from the description
      const simplePRD = {
        overview: params.description,
        objectives: [`Implement ${params.projectType || "project"} based on requirements`],
        features: [],
        timeline: "1-3 months",
      };

      return await this.generateTasksFromPRD({
        prd: JSON.stringify(simplePRD),
        maxTasks: params.maxTasks || 20,
        includeSubtasks: true,
        autoEstimate: true,
        autoPrioritize: true,
      });
    });
  }

  /**
   * Expand a task into subtasks
   */
  async expandTaskIntoSubtasks(params: {
    task: AITask;
    maxDepth?: number;
    autoEstimate?: boolean;
  }): Promise<SubTask[]> {
    return safeCall(async () => {
      // Use AI to break down the task
      const subtasks = await this.withTokenBudget(
        "subtask expansion",
        params.task,
        () =>
          this.aiProcessor.expandTaskIntoSubtasks({
            taskTitle: params.task.title,
            taskDescription: params.task.description,
            currentComplexity: params.task.complexity,
            maxDepth: params.maxDepth || MAX_SUBTASK_DEPTH,
          }),
        () => []
      );

      // Convert to SubTask format and enrich with metadata
      return subtasks.map((subtask) => ({
        ...subtask,
        complexity: subtask.complexity as TaskComplexity,
        id: subtask.id || uuidv4(),
        parentTaskId: params.task.id,
        status: TaskStatus.PENDING,
        aiGenerated: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }));
    });
  }

  /**
   * Analyze and update task complexity
   */
  async analyzeTaskComplexity(task: AITask): Promise<{
    originalComplexity: TaskComplexity;
    newComplexity: TaskComplexity;
    estimatedHours: number;
    analysis: string;
    recommendations: string[];
  }> {
    return safeCall(async () => {
      const analysis = await this.withTokenBudget(
        "complexity analysis",
        task,
        () =>
          this.aiProcessor.analyzeTaskComplexity({
            taskTitle: task.title,
            taskDescription: task.description,
            currentEstimate: task.estimatedHours,
          }),
        () => ({
          complexity: task.complexity,
          estimatedHours: task.estimatedHours ?? 0,
          analysis: "Complexity analysis skipped: AI token budget exhausted",
          riskFactors: [],
          recommendations: [],
        })
      );

      return {
        originalComplexity: task.complexity,
        newComplexity: analysis.complexity as TaskComplexity,
        estimatedHours: analysis.estimatedHours,
        analysis: analysis.analysis,
        recommendations: analysis.recommendations,
      };
    });
  }

  /**
   * Prioritize a list of tasks using AI
   */
  async prioritizeTaskList(params: {
    tasks: AITask[];
    projectGoals?: string;
    timeline?: string;
    teamSize?: number;
  }): Promise<AITask[]> {
    return safeCall(async () => {
      return await this.withTokenBudget(
        "task prioritization",
        params,
        () =>
          this.aiProcessor.prioritizeTasks({
            tasks: params.tasks,
            projectGoals: params.projectGoals,
            timeline: params.timeline,
            teamSize: params.teamSize,
          }),
        () => params.tasks
      );
    });
  }

  /**
   * Validate the dependency graph the model produced for a task set.
   *
   * The model's `dependencies` are kept, except edges that point at an id that
   * is not in the set (a hallucinated or truncated task), at the task itself,
   * or that close a cycle (a cycle makes every task in it unclaimable). Each
   * dropped edge is logged and noted on the response as a caveat.
   */
  async validateTaskDependencies(tasks: AITask[]): Promise<AITask[]> {
    const ids = new Set(tasks.map((t) => t.id));
    const dropped: string[] = [];

    // Pass 1: unknown / self / duplicate targets.
    const edges = new Map<string, TaskDependency[]>();
    for (const task of tasks) {
      const seen = new Set<string>();
      const kept: TaskDependency[] = [];
      for (const dep of task.dependencies ?? []) {
        if (dep.id === task.id) dropped.push(`${task.id}->${dep.id} (self-reference)`);
        else if (!ids.has(dep.id)) dropped.push(`${task.id}->${dep.id} (unknown task)`);
        else if (!seen.has(dep.id)) {
          seen.add(dep.id);
          kept.push(dep);
        }
      }
      edges.set(task.id, kept);
    }

    // Pass 2: drop the edge that closes each cycle (DFS back edges).
    const WHITE = 0;
    const GREY = 1;
    const BLACK = 2;
    const color = new Map<string, number>(tasks.map((t) => [t.id, WHITE]));
    const visit = (id: string): void => {
      color.set(id, GREY);
      const kept: TaskDependency[] = [];
      for (const dep of edges.get(id) ?? []) {
        const c = color.get(dep.id);
        if (c === GREY) {
          dropped.push(`${id}->${dep.id} (cycle)`);
          continue;
        }
        kept.push(dep);
        if (c === WHITE) visit(dep.id);
      }
      edges.set(id, kept);
      color.set(id, BLACK);
    };
    for (const task of tasks) if (color.get(task.id) === WHITE) visit(task.id);

    if (dropped.length > 0) {
      const note = `dropped ${dropped.length} invalid task dependency edge(s): ${dropped.join(", ")}`;
      this.logger.warn(`[TaskGeneration] ${note}`);
      markDegraded(note);
    }
    return tasks.map((task) => ({ ...task, dependencies: edges.get(task.id) ?? [] }));
  }

  /**
   * Generate acceptance criteria for a task
   */
  async generateAcceptanceCriteria(task: AITask): Promise<AcceptanceCriteria[]> {
    return safeCall(async () => {
      // For now, generate basic acceptance criteria
      // In a full implementation, you'd use AI to generate comprehensive criteria

      const criteria: AcceptanceCriteria[] = [
        {
          id: uuidv4(),
          description: `Task "${task.title}" is implemented according to specifications`,
          completed: false,
        },
        {
          id: uuidv4(),
          description: "All unit tests pass",
          completed: false,
        },
        {
          id: uuidv4(),
          description: "Code review is completed and approved",
          completed: false,
        },
      ];

      // Add specific criteria based on task type
      if (task.title.toLowerCase().includes("api")) {
        criteria.push({
          id: uuidv4(),
          description: "API endpoints return correct responses and status codes",
          completed: false,
        });
      }

      if (
        task.title.toLowerCase().includes("ui") ||
        task.title.toLowerCase().includes("frontend")
      ) {
        criteria.push({
          id: uuidv4(),
          description: "UI is responsive and accessible",
          completed: false,
        });
      }

      return criteria;
    });
  }

  /**
   * Estimate effort for a task
   */
  async estimateTaskEffort(task: AITask): Promise<{
    estimatedHours: number;
    breakdown: {
      analysis: number;
      implementation: number;
      testing: number;
      documentation: number;
    };
    confidence: "high" | "medium" | "low";
    factors: string[];
  }> {
    return safeCall(async () => {
      // Simple effort estimation based on complexity
      const baseHours = task.complexity * 3; // 3 hours per complexity point

      const breakdown = {
        analysis: Math.round(baseHours * 0.15),
        implementation: Math.round(baseHours * 0.6),
        testing: Math.round(baseHours * 0.2),
        documentation: Math.round(baseHours * 0.05),
      };

      const totalHours = Object.values(breakdown).reduce((sum, hours) => sum + hours, 0);

      return {
        estimatedHours: totalHours,
        breakdown,
        confidence: task.complexity <= 5 ? "high" : task.complexity <= 7 ? "medium" : "low",
        factors: [
          `Complexity level: ${task.complexity}/10`,
          `Task type: ${this.getTaskType(task)}`,
          `Dependencies: ${task.dependencies.length} identified`,
        ],
      };
    });
  }

  /**
   * Enrich task with additional metadata
   */
  private enrichTaskMetadata(task: AITask, prd: PRDDocument | string): AITask {
    return {
      ...task,
      sourcePRD: typeof prd === "object" ? prd.id : "external",
      tags: [
        ...task.tags,
        this.getTaskType(task),
        `complexity-${task.complexity}`,
        `priority-${task.priority}`,
      ].filter((tag, index, arr) => arr.indexOf(tag) === index), // Remove duplicates
    };
  }

  /**
   * Determine task type based on title and description
   */
  private getTaskType(task: AITask): string {
    const title = task.title.toLowerCase();
    const description = task.description.toLowerCase();

    if (title.includes("setup") || title.includes("config")) return "setup";
    if (title.includes("api") || description.includes("endpoint")) return "backend";
    if (title.includes("ui") || title.includes("frontend")) return "frontend";
    if (title.includes("test") || description.includes("testing")) return "testing";
    if (title.includes("deploy") || title.includes("infrastructure")) return "devops";
    if (title.includes("database") || title.includes("migration")) return "database";
    if (title.includes("documentation") || title.includes("docs")) return "documentation";

    return "feature";
  }

  /**
   * Generate tasks with effort estimation and dependency analysis
   */
  async generateTasksWithAnalysis(params: {
    prd: PRDDocument | string;
    projectId?: string;
    maxTasks?: number;
    businessObjectives?: string[];
    confidenceConfig?: Partial<ConfidenceConfig>;
  }): Promise<TaskGenerationResult> {
    const config = { ...DEFAULT_CONFIDENCE_CONFIG, ...params.confidenceConfig };
    const scorer = new ConfidenceScorer(config);

    // Generate enhanced tasks using existing method
    const enhancedTasks = await this.generateEnhancedTasksFromPRD({
      prd: params.prd,
      projectId: params.projectId,
      maxTasks: params.maxTasks || MAX_TASKS_PER_PRD,
      businessObjectives: params.businessObjectives,
    });

    // Reset graph for new analysis
    this.dependencyGraph = new DependencyGraph();

    // Estimates use the repository's calibration when it has one; a source that cannot be
    // read leaves them uncalibrated, with the reason in the report.
    const calibrator = await this.loadCalibrator();
    const calibration = await this.calibrationReport(calibrator);

    // Process each task with effort estimation and confidence
    const tasksWithEstimates: EnhancedTaskWithEstimate[] = [];

    for (const task of enhancedTasks) {
      // Add to dependency graph
      this.dependencyGraph.addTask(task);

      // Generate effort estimate
      const effortEstimate = calibrator.estimate({
        complexity: task.complexity,
        title: task.title,
        description: task.description,
        tags: task.tags,
      });

      // Calculate task confidence
      const prdContent = typeof params.prd === "string" ? params.prd : JSON.stringify(params.prd);

      const taskConfidence = scorer.calculateSectionConfidence({
        sectionId: task.id,
        sectionName: task.title,
        inputData: {
          description: task.description,
          context: prdContent.substring(0, 500),
          requirements: task.acceptanceCriteria.map((ac) => ac.description),
        },
        aiSelfAssessment: 0.7, // Default - could be enhanced with AI assessment
        patternMatchScore: this.calculateTaskPatternMatch(task),
      });

      tasksWithEstimates.push({
        ...task,
        effortEstimate,
        detectedDependencies: [],
        taskConfidence,
      });
    }

    // Detect implicit dependencies
    const implicitDeps = this.dependencyGraph.detectImplicitDependencies(0.5);

    // Assign detected dependencies to tasks
    for (const task of tasksWithEstimates) {
      task.detectedDependencies = implicitDeps.filter((d) => d.toTaskId === task.id);
    }

    // Run graph analysis
    const graphAnalysis = this.dependencyGraph.analyze();

    // Calculate overall confidence
    const confidenceScores = tasksWithEstimates.map((t) => t.taskConfidence);
    const aggregated = scorer.aggregateConfidence(confidenceScores);

    // Find low confidence tasks
    const lowConfidenceTasks = tasksWithEstimates.filter((t) => t.taskConfidence.tier === "low");

    // Calculate estimation stats
    const totalPoints = tasksWithEstimates.reduce((sum, t) => sum + t.effortEstimate.points, 0);
    const averageConfidence =
      tasksWithEstimates.length > 0
        ? Math.round(
            tasksWithEstimates.reduce((sum, t) => sum + t.effortEstimate.confidence, 0) /
              tasksWithEstimates.length
          )
        : 0;
    const calibrated = tasksWithEstimates.some((t) => t.effortEstimate.calibrated);

    return {
      tasks: tasksWithEstimates,
      graphAnalysis,
      overallConfidence: {
        score: aggregated.overallScore,
        tier: aggregated.overallTier,
      },
      lowConfidenceTasks,
      estimationStats: {
        totalPoints,
        averageConfidence,
        calibrated,
        calibration,
      },
    };
  }

  private async loadCalibrator(): Promise<EstimationCalibrator> {
    if (!this.calibration) return new EstimationCalibrator();
    try {
      return await this.calibration.calibrator();
    } catch {
      return new EstimationCalibrator();
    }
  }

  private async calibrationReport(calibrator: EstimationCalibrator): Promise<CalibrationReport> {
    // The source's own report names why it was unreadable; an absent source is plainly uncalibrated.
    return this.calibration ? this.calibration.report() : calibrator.getCalibrationReport();
  }

  /**
   * Calculate pattern match score for a task based on common patterns
   */
  private calculateTaskPatternMatch(task: AITask): number {
    let score = 0.5;

    // Tasks with clear acceptance criteria score higher
    if (task.acceptanceCriteria.length >= 3) score += 0.15;
    else if (task.acceptanceCriteria.length >= 1) score += 0.08;

    // Tasks with explicit dependencies score higher
    if (task.dependencies.length > 0) score += 0.1;

    // Tasks with reasonable description length
    if (task.description.length >= 100) score += 0.1;
    else if (task.description.length >= 50) score += 0.05;

    // Tasks with tags for categorization
    if (task.tags.length > 0) score += 0.05;

    return Math.min(1, score);
  }
}
