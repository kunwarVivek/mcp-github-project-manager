import { type LanguageModel, Output } from "ai";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import {
  type AIGenerationMetadata,
  type AITask,
  AITaskSchema,
  type ConfidenceConfig,
  DEFAULT_CONFIDENCE_CONFIG,
  type FeatureRequirement,
  FeatureRequirementSchema,
  type PRDDocument,
  PRDDocumentSchema,
  type SectionConfidence,
  TaskPriority,
  TaskPrioritySchema,
  TaskStatus,
} from "../../domain/ai-types";
import { type ILogger, Logger } from "../../infrastructure/logger";
import { InputSanitizer } from "../utils/InputSanitizer";
import { AIServiceFactory } from "./AIServiceFactory";
import { ConfidenceScorer } from "./ConfidenceScorer";
import { AIServiceError, currentRecorder, trackedGenerateText } from "./context/response-meta";
import { defaultPromptRegistry } from "./prompts";
import { CONFIDENCE_PROMPT_IDS, withConfidenceAssessment } from "./prompts/ConfidencePrompts";
import { PRD_PROMPT_CONFIGS, PRD_PROMPT_IDS } from "./prompts/PRDGenerationPrompts";
import { TASK_PROMPT_CONFIGS } from "./prompts/TaskGenerationPrompts";

/** `LanguageModel` is either a gateway model id string or a model object. */
function modelIdOf(model: LanguageModel): string {
  return typeof model === "string" ? model : model.modelId;
}

/** A subtask produced by AI task expansion (or its deterministic fallback). */
export interface GeneratedSubtask {
  id: string;
  title: string;
  description: string;
  complexity: number;
  estimatedHours: number;
}

/** Prompt lines for the optional team constraints of task generation (empty when there are none). */
function taskConstraints(params: { teamSkills?: string[]; targetComplexity?: number }): string {
  const lines: string[] = [];
  if (params.teamSkills?.length) {
    const skills = params.teamSkills.map((skill) => InputSanitizer.sanitizeText(skill)).join(", ");
    lines.push(
      `Team Skills: ${skills} (plan tasks this team can staff; tag each task with the skill it needs)`
    );
  }
  if (params.targetComplexity !== undefined) {
    lines.push(
      `Target Complexity: no single task may exceed complexity ${params.targetComplexity}/10; split larger work into smaller tasks`
    );
  }
  return lines.length > 0 ? `\n\nTEAM CONSTRAINTS:\n${lines.join("\n")}\n` : "";
}

/**
 * Core AI Task Processor using Vercel AI SDK
 */
export class AITaskProcessor {
  private aiFactory: AIServiceFactory;
  private readonly logger: ILogger;

  /**
   * @param aiFactory - AI service factory for model access. When omitted (DI mode),
   *   defaults to the global singleton via `AIServiceFactory.getInstance()`.
   * @param logger - Logger instance for diagnostics. When omitted, defaults to
   *   the global singleton via `Logger.getInstance()`.
   */
  constructor(aiFactory?: AIServiceFactory, logger?: ILogger) {
    this.aiFactory = aiFactory ?? AIServiceFactory.getInstance();
    this.logger = logger ?? Logger.getInstance();
  }

  /** An `AI_UNAVAILABLE` error, also noted on the ambient AI operation (so its meta says degraded). */
  private unavailable(message: string): AIServiceError {
    const error = new AIServiceError("AI_UNAVAILABLE", message);
    currentRecorder()?.recordUnavailable(error);
    return error;
  }

  /**
   * Get AI model with fallback logic
   */
  private getModelWithFallback(
    preferredType?: "main" | "research" | "fallback" | "prd"
  ): LanguageModel {
    let model: LanguageModel | null = null;

    if (preferredType) {
      model = this.aiFactory.getModel(preferredType);
    }

    if (!model) {
      model = this.aiFactory.getBestAvailableModel();
    }

    if (!model) {
      const { hasAnyProvider } = this.aiFactory.validateConfiguration();
      if (hasAnyProvider) {
        throw this.unavailable(
          "AI provider credentials found but no model configured. " +
            'Set AI_MAIN_MODEL (e.g. "claude-sonnet-4-20250514", "gpt-4o-mini", "gemini-2.0-flash") ' +
            "or per-role models (AI_PRD_MODEL, AI_RESEARCH_MODEL, AI_FALLBACK_MODEL)."
        );
      }
      throw this.unavailable(
        "No AI provider configured. Set an API key (ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, PERPLEXITY_API_KEY) " +
          "or Gemini via Vertex AI (GOOGLE_VERTEX_PROJECT + Google Application Default Credentials) " +
          "and a model (AI_MAIN_MODEL), or use per-role config (AI_MAIN_PROVIDER + AI_MAIN_API_KEY + AI_MAIN_MODEL). " +
          "See docs/CONFIGURATION.md for OpenRouter, Ollama, and other provider examples."
      );
    }

    return model;
  }

  /**
   * Generate PRD from project idea
   */
  async generatePRDFromIdea(params: {
    projectIdea: string;
    targetUsers?: string;
    timeline?: string;
    complexity?: string;
  }): Promise<PRDDocument> {
    const config = PRD_PROMPT_CONFIGS.generateFromIdea;
    const model = this.getModelWithFallback("prd");

    const prompt = defaultPromptRegistry.render(config.userPromptId, {
      projectIdea: InputSanitizer.sanitizePRDContent(params.projectIdea),
      targetUsers: InputSanitizer.sanitizeText(params.targetUsers || "General users"),
      timeline: InputSanitizer.sanitizeText(params.timeline || "3-6 months"),
      complexity: InputSanitizer.sanitizeText(params.complexity || "medium"),
    });

    try {
      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.object({ schema: PRDDocumentSchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      // Add AI metadata
      const prd = result.output;
      prd.id = uuidv4();
      prd.aiGenerated = true;
      prd.aiMetadata = this.createAIMetadata(modelIdOf(model), prompt);
      prd.createdAt = new Date().toISOString();
      prd.updatedAt = new Date().toISOString();

      return prd;
    } catch (error) {
      this.logger.error("Error generating PRD from idea", error);
      throw new AIServiceError(
        "AI_CALL_FAILED",
        `Failed to generate PRD: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error }
      );
    }
  }

  /**
   * Market and competitive research notes for a PRD, from the research model role
   * (else the prd role). Returns `undefined` when neither role is configured (the
   * main/best-available model is deliberately not used: research is its own spend)
   * or the research call fails (the operation is then marked degraded).
   */
  async researchForPRD(params: {
    projectIdea: string;
    industryContext?: string;
  }): Promise<string | undefined> {
    const model = this.aiFactory.getModel("research") ?? this.aiFactory.getModel("prd");
    if (!model) return undefined;
    const prompt = defaultPromptRegistry.render(PRD_PROMPT_IDS.research, {
      projectIdea: InputSanitizer.sanitizePRDContent(params.projectIdea),
      industryContext: InputSanitizer.sanitizeText(params.industryContext || "not specified"),
    });
    try {
      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(PRD_PROMPT_IDS.system),
        prompt,
        maxOutputTokens: 1500,
        temperature: 0.4,
      });
      return result.text.trim() || undefined;
    } catch (error) {
      this.logger.error("Error researching PRD market context", error);
      return undefined;
    }
  }

  /**
   * Generate PRD with per-section confidence scoring
   */
  async generatePRDWithConfidence(params: {
    projectIdea: string;
    targetUsers?: string;
    timeline?: string;
    complexity?: string;
    confidenceConfig?: Partial<ConfidenceConfig>;
  }): Promise<{
    prd: PRDDocument;
    sectionConfidence: SectionConfidence[];
    overallConfidence: { score: number; tier: "high" | "medium" | "low" };
    lowConfidenceSections: SectionConfidence[];
  }> {
    const config = { ...DEFAULT_CONFIDENCE_CONFIG, ...params.confidenceConfig };
    const scorer = new ConfidenceScorer(config);

    // Generate PRD with confidence request
    const prdConfig = PRD_PROMPT_CONFIGS.generateFromIdea;
    const model = this.getModelWithFallback("prd");

    const prompt =
      defaultPromptRegistry.render(prdConfig.userPromptId, {
        projectIdea: InputSanitizer.sanitizePRDContent(params.projectIdea),
        targetUsers: InputSanitizer.sanitizeText(params.targetUsers || "General users"),
        timeline: InputSanitizer.sanitizeText(params.timeline || "3-6 months"),
        complexity: InputSanitizer.sanitizeText(params.complexity || "medium"),
      }) + defaultPromptRegistry.render(CONFIDENCE_PROMPT_IDS.selfAssessmentSuffix);

    // Use schema with confidence assessment
    const PRDWithConfidenceSchema = withConfidenceAssessment(PRDDocumentSchema);

    try {
      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(prdConfig.systemPromptId),
        prompt,
        output: Output.object({ schema: PRDWithConfidenceSchema }),
        maxOutputTokens: prdConfig.maxTokens + 500, // Extra tokens for confidence
        temperature: prdConfig.temperature,
      });

      const generated = result.output;
      const aiAssessment = generated.confidenceAssessment;

      // Calculate per-section confidence
      const sectionConfidence: SectionConfidence[] = [];

      // Overview section
      sectionConfidence.push(
        scorer.calculateSectionConfidence({
          sectionId: "overview",
          sectionName: "Overview",
          inputData: { description: params.projectIdea },
          aiSelfAssessment: aiAssessment.score / 100,
          aiReasoning: aiAssessment.reasoning,
          uncertainAreas: aiAssessment.uncertainAreas,
        })
      );

      // Features section
      sectionConfidence.push(
        scorer.calculateSectionConfidence({
          sectionId: "features",
          sectionName: "Features",
          inputData: {
            description: params.projectIdea,
            context: params.targetUsers,
          },
          aiSelfAssessment: Math.max(0, aiAssessment.score - 10) / 100, // Features often less certain
          aiReasoning: aiAssessment.reasoning,
          uncertainAreas: aiAssessment.uncertainAreas.filter((a) =>
            a.toLowerCase().includes("feature")
          ),
        })
      );

      // Technical requirements section
      sectionConfidence.push(
        scorer.calculateSectionConfidence({
          sectionId: "technicalRequirements",
          sectionName: "Technical Requirements",
          inputData: {
            description: params.projectIdea,
            constraints: params.complexity ? [`Complexity: ${params.complexity}`] : [],
          },
          aiSelfAssessment: Math.max(0, aiAssessment.score - 15) / 100, // Tech reqs often assumed
          aiReasoning: aiAssessment.reasoning,
        })
      );

      // Aggregate confidence
      const aggregated = scorer.aggregateConfidence(sectionConfidence);

      // Build PRD without confidence field
      const prd: PRDDocument = {
        ...generated,
        id: uuidv4(),
        aiGenerated: true,
        aiMetadata: this.createAIMetadata(modelIdOf(model), prompt),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      delete (prd as unknown as Record<string, unknown>).confidenceAssessment;

      return {
        prd,
        sectionConfidence,
        overallConfidence: {
          score: aggregated.overallScore,
          tier: aggregated.overallTier,
        },
        lowConfidenceSections: aggregated.lowConfidenceSections,
      };
    } catch (error) {
      this.logger.error("Error generating PRD with confidence", error);
      throw new AIServiceError(
        "AI_CALL_FAILED",
        `Failed to generate PRD: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error }
      );
    }
  }

  /**
   * Enhance existing PRD
   */
  async enhancePRD(params: {
    currentPRD: string;
    enhancementType: string;
    focusAreas?: string[];
  }): Promise<PRDDocument> {
    const config = PRD_PROMPT_CONFIGS.enhanceExisting;
    const model = this.getModelWithFallback("prd");

    const prompt = defaultPromptRegistry.render(config.userPromptId, {
      currentPRD: InputSanitizer.sanitizePRDContent(params.currentPRD),
      enhancementType: InputSanitizer.sanitizeText(params.enhancementType),
      focusAreas: params.focusAreas?.join(", ") || "general improvements",
    });

    try {
      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.object({ schema: PRDDocumentSchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      const prd = result.output;
      prd.aiGenerated = true;
      prd.aiMetadata = this.createAIMetadata(modelIdOf(model), prompt);
      prd.updatedAt = new Date().toISOString();

      return prd;
    } catch (error) {
      this.logger.error("Error enhancing PRD", error);
      throw new AIServiceError(
        "AI_CALL_FAILED",
        `Failed to enhance PRD: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error }
      );
    }
  }

  /**
   * Extract features from PRD
   */
  async extractFeaturesFromPRD(prdContent: string): Promise<FeatureRequirement[]> {
    const config = PRD_PROMPT_CONFIGS.extractFeatures;
    const model = this.getModelWithFallback("main");

    const prompt = defaultPromptRegistry.render(config.userPromptId, {
      prdContent: InputSanitizer.sanitizePRDContent(prdContent),
    });

    try {
      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.array({ element: FeatureRequirementSchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      return result.output.map((feature) => ({
        ...feature,
        id: feature.id || uuidv4(),
      }));
    } catch (error) {
      this.logger.error("Error extracting features from PRD", error);
      throw new AIServiceError(
        "AI_CALL_FAILED",
        `Failed to extract features: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error }
      );
    }
  }

  /**
   * Generate tasks from PRD
   */
  async generateTasksFromPRD(params: {
    prdContent: string;
    maxTasks?: number;
    includeSubtasks?: boolean;
    autoEstimate?: boolean;
    /** Skills the team has; the model plans tasks it can staff. */
    teamSkills?: string[];
    /** Maximum complexity (1-10) of any single task; larger work is split. */
    targetComplexity?: number;
  }): Promise<AITask[]> {
    const config = TASK_PROMPT_CONFIGS.generateFromPRD;
    const model = this.getModelWithFallback("main");

    const prompt =
      defaultPromptRegistry.render(config.userPromptId, {
        prdContent: InputSanitizer.sanitizePRDContent(params.prdContent),
        maxTasks: String(params.maxTasks || 30),
        includeSubtasks: String(params.includeSubtasks || true),
        autoEstimate: String(params.autoEstimate || true),
      }) + taskConstraints(params);
    try {
      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.array({ element: AITaskSchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      return result.output.map((task) => ({
        ...task,
        id: task.id || uuidv4(),
        status: TaskStatus.PENDING,
        aiGenerated: true,
        aiMetadata: this.createAIMetadata(modelIdOf(model), prompt),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        subtasks: task.subtasks || [],
        dependencies: task.dependencies || [],
        acceptanceCriteria: task.acceptanceCriteria || [],
        tags: task.tags || [],
      }));
    } catch (error) {
      this.logger.error("Error generating tasks from PRD", error);
      throw new AIServiceError(
        "AI_CALL_FAILED",
        `Failed to generate tasks: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error }
      );
    }
  }

  /**
   * Analyze task complexity
   */
  async analyzeTaskComplexity(params: {
    taskTitle: string;
    taskDescription: string;
    currentEstimate?: number;
  }): Promise<{
    complexity: number;
    estimatedHours: number;
    analysis: string;
    riskFactors: string[];
    recommendations: string[];
  }> {
    const config = TASK_PROMPT_CONFIGS.analyzeComplexity;
    const model = this.getModelWithFallback("main");

    const prompt = defaultPromptRegistry.render(config.userPromptId, {
      taskTitle: InputSanitizer.sanitizeTaskContent(params.taskTitle),
      taskDescription: InputSanitizer.sanitizeTaskContent(params.taskDescription),
      currentEstimate: String(params.currentEstimate || "not provided"),
    });

    try {
      const ComplexitySchema = z.object({
        complexity: z.number().min(1).max(10),
        estimatedHours: z.number().positive(),
        analysis: z.string(),
        riskFactors: z.array(z.string()),
        recommendations: z.array(z.string()),
      });

      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.object({ schema: ComplexitySchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      return result.output;
    } catch (error) {
      this.logger.error("Error analyzing task complexity", error);
      return {
        complexity: 5,
        estimatedHours: 20,
        analysis: "Fallback: AI analysis unavailable",
        riskFactors: [],
        recommendations: [],
      };
    }
  }

  /**
   * Expand task into subtasks
   */
  async expandTaskIntoSubtasks(params: {
    taskTitle: string;
    taskDescription: string;
    currentComplexity: number;
    maxDepth: number;
  }): Promise<GeneratedSubtask[]> {
    const config = TASK_PROMPT_CONFIGS.expandTask;
    const model = this.getModelWithFallback("main");

    const prompt = defaultPromptRegistry.render(config.userPromptId, {
      taskTitle: InputSanitizer.sanitizeTaskContent(params.taskTitle),
      taskDescription: InputSanitizer.sanitizeTaskContent(params.taskDescription),
      currentComplexity: String(params.currentComplexity),
      maxDepth: String(params.maxDepth),
    });

    try {
      const SubtaskSchema = z.object({
        subtasks: z.array(
          z.object({
            title: z.string(),
            description: z.string(),
            complexity: z.number().min(1).max(10),
            estimatedHours: z.number().positive(),
          })
        ),
      });

      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.object({ schema: SubtaskSchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      return result.output.subtasks.map((subtask) => ({
        id: uuidv4(),
        ...subtask,
      }));
    } catch (error) {
      this.logger.error("Error expanding task into subtasks, using fallback", error);
      // Fallback to hardcoded structure
      return [
        {
          id: uuidv4(),
          title: `${params.taskTitle} - Setup`,
          description: "Initial setup and preparation",
          complexity: Math.max(1, Math.floor(params.currentComplexity / 3)),
          estimatedHours: 2,
        },
        {
          id: uuidv4(),
          title: `${params.taskTitle} - Implementation`,
          description: "Core implementation work",
          complexity: Math.max(1, Math.floor(params.currentComplexity / 2)),
          estimatedHours: 4,
        },
        {
          id: uuidv4(),
          title: `${params.taskTitle} - Testing`,
          description: "Testing and validation",
          complexity: Math.max(1, Math.floor(params.currentComplexity / 4)),
          estimatedHours: 2,
        },
      ];
    }
  }

  /**
   * Prioritize tasks using AI
   */
  async prioritizeTasks(params: {
    tasks: AITask[];
    projectGoals?: string;
    timeline?: string;
    teamSize?: number;
  }): Promise<AITask[]> {
    const config = TASK_PROMPT_CONFIGS.prioritizeTasks;
    const model = this.getModelWithFallback("main");

    const prompt = defaultPromptRegistry.render(config.userPromptId, {
      taskList: JSON.stringify(
        params.tasks.map((t) => ({
          id: t.id,
          title: InputSanitizer.sanitizeTaskContent(t.title),
          description: InputSanitizer.sanitizeTaskContent(t.description),
        }))
      ),
      projectGoals: InputSanitizer.sanitizeText(params.projectGoals || "Deliver MVP quickly"),
      timeline: InputSanitizer.sanitizeText(params.timeline || "3 months"),
      teamSize: String(params.teamSize || 3),
    });

    try {
      const PrioritySchema = z.object({
        priorities: z.array(
          z.object({
            taskId: z.string(),
            priority: TaskPrioritySchema,
          })
        ),
      });

      const result = await trackedGenerateText({
        model,
        instructions: defaultPromptRegistry.render(config.systemPromptId),
        prompt,
        output: Output.object({ schema: PrioritySchema }),
        maxOutputTokens: config.maxTokens,
        temperature: config.temperature,
      });

      // Map AI-assigned priorities onto input tasks by taskId
      const priorityMap = new Map(result.output.priorities.map((p) => [p.taskId, p.priority]));

      return params.tasks.map((task, index) => ({
        ...task,
        priority:
          priorityMap.get(task.id) ?? this.assignPriorityBasedOnIndex(index, params.tasks.length),
        updatedAt: new Date().toISOString(),
      }));
    } catch (error) {
      this.logger.error("Error prioritizing tasks, using fallback", error);
      // Fallback to index-based priority assignment
      return params.tasks.map((task, index) => ({
        ...task,
        priority: this.assignPriorityBasedOnIndex(index, params.tasks.length),
        updatedAt: new Date().toISOString(),
      }));
    }
  }

  /**
   * Create AI generation metadata
   */
  private createAIMetadata(modelId: string, prompt: string): AIGenerationMetadata {
    return {
      generatedBy: modelId,
      generatedAt: new Date().toISOString(),
      prompt: prompt.substring(0, 500) + (prompt.length > 500 ? "..." : ""),
      confidence: 0.8, // Would be calculated based on model response
      version: "1.0.0",
    };
  }

  /**
   * Assign priority based on task index (simplified logic)
   */
  private assignPriorityBasedOnIndex(index: number, total: number): TaskPriority {
    const ratio = index / total;
    if (ratio < 0.2) return TaskPriority.CRITICAL;
    if (ratio < 0.4) return TaskPriority.HIGH;
    if (ratio < 0.7) return TaskPriority.MEDIUM;
    return TaskPriority.LOW;
  }

  /**
   * Test AI connection
   */
  async testConnection(): Promise<boolean> {
    try {
      const model = this.aiFactory.getBestAvailableModel();
      if (!model) {
        this.logger.warn("No AI models available for testing");
        return false;
      }

      await trackedGenerateText({
        model,
        prompt: "Test connection",
        maxOutputTokens: 10,
      });
      return true;
    } catch (error) {
      this.logger.error("AI connection test failed", error);
      return false;
    }
  }
}
