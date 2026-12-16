import { v4 as uuidv4 } from "uuid";
import {
  type ConfidenceConfig,
  type FeatureRequirement,
  type PRDDocument,
  PRDDocumentSchema,
  type SectionConfidence,
  TaskPriority,
} from "../domain/ai-types";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import { AITaskProcessor } from "./ai/AITaskProcessor";
import { AIContextLoader } from "./ai/context/AIContextLoader";
import {
  type ChangeSet,
  newChangeSet,
  type ProposedChange,
  runChange,
  shouldApply,
} from "./ai/context/change-set";
import { PRDStore, prdToMarkdown, type StoredPRD } from "./ai/context/PRDStore";
import { type AIResponseMeta, withAIMeta } from "./ai/context/response-meta";
import type { ProjectManagementService } from "./ProjectManagementService";
import { InputSanitizer } from "./utils/InputSanitizer";
import { safeCall } from "./utils/safeCall";

const GROUNDING_BUDGET_TOKENS = 1500;

export interface PRDGenerationParams {
  projectIdea: string;
  projectName: string;
  targetUsers?: string[];
  timeline?: string;
  complexity?: "low" | "medium" | "high";
  author: string;
  stakeholders?: string[];
  /** Industry or domain the project belongs to; the PRD is written for it. */
  industryContext?: string;
  /** Ground the PRD on market and competitive research from the research model role. */
  includeResearch?: boolean;
}

/** Whether requested research was done, and why not when it was not. */
export interface PRDResearchOutcome {
  included: boolean;
  /** Present when research was requested but skipped. */
  caveat?: string;
}

/** A drafted PRD: preview by default, persisted as a `prd` issue with `apply: true`. */
export interface PRDDraftResult {
  prd: PRDDocument;
  /** The markdown that is (or would be) the issue body. */
  markdown: string;
  mode: "preview" | "applied";
  /** The stored PRD issue; present only after `apply: true` succeeded. */
  stored?: StoredPRD;
  /** Present only when `includeResearch` was requested. */
  research?: PRDResearchOutcome;
  changes: ChangeSet;
  meta: AIResponseMeta;
}

/** A revised stored PRD: preview by default, written back to its issue with `apply: true`. */
export interface PRDRevisionResult {
  /** The PRD issue that was (or would be) updated. */
  source: StoredPRD;
  prd: PRDDocument;
  markdown: string;
  mode: "preview" | "applied";
  stored?: StoredPRD;
  changes: ChangeSet;
  meta: AIResponseMeta;
}

/**
 * Service for generating and managing Product Requirements Documents (PRDs).
 *
 * A PRD is a GitHub issue labelled `prd` (see {@link PRDStore}); give the service
 * a ProjectManagementService to enable grounding on the real backlog/sprint and
 * persistence. Without one it still generates, but `draftPRD` cannot `apply`.
 */
export class PRDGenerationService {
  private aiProcessor: AITaskProcessor;
  private readonly context?: AIContextLoader;
  private readonly store?: PRDStore;

  constructor(aiFactory?: AIServiceFactory, projectService?: ProjectManagementService) {
    this.aiProcessor = new AITaskProcessor(aiFactory);
    if (projectService) {
      this.context = new AIContextLoader(projectService);
      this.store = new PRDStore(projectService);
    }
  }

  /** The durable PRD store (undefined without a ProjectManagementService). */
  get prds(): PRDStore | undefined {
    return this.store;
  }

  /**
   * Draft a PRD grounded on the real backlog and active sprint (so it does not
   * duplicate work that exists). Preview by default; `apply: true` creates the
   * `prd` issue and returns it in `stored`, so later actions can refer to the PRD
   * by issue number.
   *
   * @throws AIServiceError `AI_UNAVAILABLE` / `AI_CALL_FAILED` (`meta.degraded: true`).
   */
  async draftPRD(params: PRDGenerationParams & { apply?: boolean }): Promise<PRDDraftResult> {
    if (shouldApply(params.apply) && !this.store) {
      throw new Error("Persisting a PRD requires a ProjectManagementService");
    }
    const { value, meta } = await withAIMeta(async () => {
      let existingWork = "";
      if (this.context) {
        const grounding = await this.context.load({
          sprint: {},
          backlog: { limit: 30 },
          budgetTokens: GROUNDING_BUDGET_TOKENS,
        });
        existingWork = grounding.text;
      }
      let research: PRDResearchOutcome | undefined;
      let researchNotes: string | undefined;
      if (params.includeResearch) {
        researchNotes = await this.aiProcessor.researchForPRD({
          projectIdea: params.projectIdea,
          industryContext: params.industryContext,
        });
        research = researchNotes
          ? { included: true }
          : {
              included: false,
              caveat:
                "Research was skipped: no research or prd model is configured (AI_RESEARCH_MODEL / AI_PRD_MODEL) or the research call failed; the PRD was drafted without it.",
            };
      }
      const prd = await this.buildPRD(params, existingWork, researchNotes);
      const markdown = prdToMarkdown(prd);

      const change: ProposedChange = {
        op: "create_issue",
        target: "prd:new",
        summary: `create issue "${prd.title}" labelled "prd" (${markdown.length} characters)`,
        patch: { title: prd.title, labels: ["prd"], body: markdown },
      };
      const changes = newChangeSet(params.apply, [change]);
      let stored: StoredPRD | undefined;
      if (shouldApply(params.apply) && this.store) {
        const store = this.store;
        await runChange(changes, change, async () => {
          stored = await store.createFromDocument(prd);
        });
      }
      return {
        prd,
        markdown,
        mode: changes.mode,
        ...(stored ? { stored } : {}),
        ...(research ? { research } : {}),
        changes,
      };
    });
    return { ...value, meta };
  }

  /**
   * Enhance a stored PRD (referenced by issue number, e.g. `"42"`). Preview by
   * default: returns the revised markdown; `apply: true` writes it back to the
   * issue body.
   *
   * @throws PRDStoreError `INVALID_PRD_REFERENCE` / `PRD_NOT_FOUND` / `NOT_A_PRD`;
   *   AIServiceError when the model is unavailable or fails (`meta.degraded: true`).
   */
  async reviseStoredPRD(params: {
    prd: string | number;
    enhancementType: "comprehensive" | "technical" | "user_focused" | "business_focused";
    focusAreas?: string[];
    apply?: boolean;
  }): Promise<PRDRevisionResult> {
    const store = this.store;
    if (!store) throw new Error("Revising a stored PRD requires a ProjectManagementService");
    const { value, meta } = await withAIMeta(async () => {
      const source = await store.read(params.prd);
      const revised = await this.aiProcessor.enhancePRD({
        currentPRD: source.markdown,
        enhancementType: params.enhancementType,
        focusAreas: params.focusAreas,
      });
      const previousVersion = /<!-- mcp-gpm:prd [^>]*version=(\S+) -->/.exec(source.markdown)?.[1];
      revised.version = this.incrementVersion(previousVersion ?? "1.0.0");
      const prd = PRDDocumentSchema.parse({
        ...revised,
        title: source.title.replace(/^PRD:\s*/i, ""),
      });
      const markdown = prdToMarkdown(prd);

      const change: ProposedChange = {
        op: "update_issue_body",
        target: `issue:${source.issueNumber}`,
        summary: `replace the body of PRD #${source.issueNumber} with the revised version ${prd.version}`,
        patch: { body: markdown },
      };
      const changes = newChangeSet(params.apply, [change]);
      let stored: StoredPRD | undefined;
      if (shouldApply(params.apply)) {
        await runChange(changes, change, async () => {
          stored = await store.update(source.issueNumber, { markdown });
        });
      }
      return {
        source,
        prd,
        markdown,
        mode: changes.mode,
        ...(stored ? { stored } : {}),
        changes,
      };
    });
    return { ...value, meta };
  }

  /**
   * Generate a comprehensive PRD from a project idea
   */
  async generatePRDFromIdea(params: PRDGenerationParams): Promise<PRDDocument> {
    return safeCall(() => this.buildPRD(params));
  }

  private async buildPRD(
    params: PRDGenerationParams,
    existingWork?: string,
    researchNotes?: string
  ): Promise<PRDDocument> {
    // Sanitize inputs
    const projectIdea = InputSanitizer.sanitizePRDContent(params.projectIdea);
    const projectName = InputSanitizer.sanitizeText(params.projectName);

    if (!projectIdea) {
      throw new Error("Project idea is required");
    }

    if (!projectName) {
      throw new Error("Project name is required");
    }

    // Existing work is context for the model, never part of the user's idea text
    // that ends up in the PRD.
    const industry = params.industryContext
      ? InputSanitizer.sanitizeText(params.industryContext)
      : undefined;
    const ideaForModel = [
      projectIdea,
      industry && `INDUSTRY CONTEXT (write the PRD for this domain):\n${industry}`,
      researchNotes &&
        `MARKET RESEARCH (use it; keep its stated assumptions as assumptions):\n${researchNotes}`,
      existingWork &&
        `EXISTING WORK IN THE REPOSITORY (do not duplicate it; build on it):\n${existingWork}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    // Generate PRD using AI
    const generatedPRD = await this.aiProcessor.generatePRDFromIdea({
      projectIdea: ideaForModel,
      targetUsers: params.targetUsers?.join(", "),
      timeline: params.timeline,
      complexity: params.complexity,
    });

    // Enhance with provided metadata, then validate.
    return PRDDocumentSchema.parse({
      ...generatedPRD,
      title: projectName,
      author: params.author,
      stakeholders: params.stakeholders || [],
      version: "1.0.0",
    } satisfies PRDDocument);
  }

  /**
   * Generate PRD with confidence scoring per section
   */
  async generatePRDWithConfidence(params: {
    projectIdea: string;
    projectName: string;
    targetUsers?: string[];
    timeline?: string;
    complexity?: "low" | "medium" | "high";
    author: string;
    stakeholders?: string[];
    confidenceConfig?: Partial<ConfidenceConfig>;
  }): Promise<{
    prd: PRDDocument;
    sectionConfidence: SectionConfidence[];
    overallConfidence: { score: number; tier: "high" | "medium" | "low" };
    lowConfidenceSections: SectionConfidence[];
  }> {
    return safeCall(async () => {
      // Sanitize inputs
      const projectIdea = InputSanitizer.sanitizePRDContent(params.projectIdea);
      const projectName = InputSanitizer.sanitizeText(params.projectName);

      if (!projectIdea) {
        throw new Error("Project idea is required");
      }

      if (!projectName) {
        throw new Error("Project name is required");
      }

      const result = await this.aiProcessor.generatePRDWithConfidence({
        projectIdea,
        targetUsers: params.targetUsers?.join(", "),
        timeline: params.timeline,
        complexity: params.complexity,
        confidenceConfig: params.confidenceConfig,
      });

      // Enhance PRD with provided metadata
      const enhancedPRD: PRDDocument = {
        ...result.prd,
        title: projectName,
        author: params.author,
        stakeholders: params.stakeholders || [],
        version: "1.0.0",
      };

      // Validate
      const validatedPRD = PRDDocumentSchema.parse(enhancedPRD);

      return {
        prd: validatedPRD,
        sectionConfidence: result.sectionConfidence,
        overallConfidence: result.overallConfidence,
        lowConfidenceSections: result.lowConfidenceSections,
      };
    });
  }

  /**
   * Enhance an existing PRD with AI assistance
   */
  async enhancePRD(params: {
    currentPRD: PRDDocument | string;
    enhancementType: "comprehensive" | "technical" | "user_focused" | "business_focused";
    focusAreas?: string[];
    includeResearch?: boolean;
  }): Promise<PRDDocument> {
    return safeCall(async () => {
      const currentPRDContent =
        typeof params.currentPRD === "string"
          ? params.currentPRD
          : JSON.stringify(params.currentPRD, null, 2);

      const enhancedPRD = await this.aiProcessor.enhancePRD({
        currentPRD: currentPRDContent,
        enhancementType: params.enhancementType,
        focusAreas: params.focusAreas,
      });

      // If we started with a PRD object, preserve some original metadata
      if (typeof params.currentPRD === "object") {
        enhancedPRD.id = params.currentPRD.id;
        enhancedPRD.createdAt = params.currentPRD.createdAt;
        enhancedPRD.author = params.currentPRD.author;
        enhancedPRD.version = this.incrementVersion(params.currentPRD.version);
      }

      return PRDDocumentSchema.parse(enhancedPRD);
    });
  }

  /**
   * Extract and analyze features from a PRD
   */
  async extractFeaturesFromPRD(prd: PRDDocument | string): Promise<FeatureRequirement[]> {
    return safeCall(async () => {
      const prdContent = typeof prd === "string" ? prd : JSON.stringify(prd, null, 2);

      const features = await this.aiProcessor.extractFeaturesFromPRD(prdContent);

      // Validate and enhance features
      return features.map((feature) => ({
        ...feature,
        id: feature.id || uuidv4(),
      }));
    });
  }

  /**
   * Validate PRD completeness and quality
   */
  async validatePRDCompleteness(prd: PRDDocument): Promise<{
    isComplete: boolean;
    score: number; // 0-100
    missingElements: string[];
    recommendations: string[];
    qualityIssues: string[];
  }> {
    return safeCall(async () => {
      // Basic validation using schema
      const validationResult = PRDDocumentSchema.safeParse(prd);

      if (!validationResult.success) {
        return {
          isComplete: false,
          score: 0,
          missingElements: validationResult.error.issues.map((e) => e.message),
          recommendations: ["Fix schema validation errors"],
          qualityIssues: ["PRD does not match required structure"],
        };
      }

      // Content-based validation
      const contentScore = this.calculateContentScore(prd);
      const missingElements = this.identifyMissingElements(prd);
      const recommendations = this.generateRecommendations(prd, missingElements);

      return {
        isComplete: contentScore >= 80 && missingElements.length === 0,
        score: contentScore,
        missingElements,
        recommendations,
        qualityIssues: this.identifyQualityIssues(prd),
      };
    });
  }

  /**
   * Generate user stories from PRD features
   */
  async generateUserStoriesFromFeatures(features: FeatureRequirement[]): Promise<{
    [featureId: string]: {
      userStories: string[];
      acceptanceCriteria: string[];
    };
  }> {
    return safeCall(async () => {
      const userStoriesMap: {
        [featureId: string]: { userStories: string[]; acceptanceCriteria: string[] };
      } = {};

      for (const feature of features) {
        // For now, use the existing user stories and acceptance criteria
        // In a full implementation, you'd call AI to generate more comprehensive stories
        userStoriesMap[feature.id] = {
          userStories: feature.userStories,
          acceptanceCriteria: feature.acceptanceCriteria,
        };
      }

      return userStoriesMap;
    });
  }

  /**
   * Create a PRD template for a specific industry or project type
   */
  createPRDTemplate(
    type: "web_app" | "mobile_app" | "api" | "saas" | "ecommerce"
  ): Partial<PRDDocument> {
    const baseTemplate = {
      id: uuidv4(),
      version: "1.0.0",
      aiGenerated: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tags: [type],
      stakeholders: [],
      milestones: [],
      successMetrics: [],
    };

    switch (type) {
      case "web_app":
        return {
          ...baseTemplate,
          title: "Web Application PRD Template",
          overview: "Template for web application development projects",
          objectives: [
            "Create responsive web application",
            "Ensure cross-browser compatibility",
            "Implement user authentication",
            "Provide intuitive user experience",
          ],
          technicalRequirements: [
            {
              id: uuidv4(),
              category: "performance",
              requirement: "Page load time under 3 seconds",
              rationale: "User experience and SEO requirements",
              priority: TaskPriority.HIGH,
            },
            {
              id: uuidv4(),
              category: "security",
              requirement: "HTTPS encryption for all communications",
              rationale: "Data security and privacy compliance",
              priority: TaskPriority.CRITICAL,
            },
          ],
        };

      case "mobile_app":
        return {
          ...baseTemplate,
          title: "Mobile Application PRD Template",
          overview: "Template for mobile application development projects",
          objectives: [
            "Create native or cross-platform mobile app",
            "Ensure optimal performance on mobile devices",
            "Implement offline functionality",
            "Provide seamless user experience",
          ],
        };

      case "api":
        return {
          ...baseTemplate,
          title: "API Development PRD Template",
          overview: "Template for API development projects",
          objectives: [
            "Create RESTful API endpoints",
            "Ensure proper authentication and authorization",
            "Implement comprehensive error handling",
            "Provide clear API documentation",
          ],
        };

      default:
        return baseTemplate;
    }
  }

  /**
   * Calculate content completeness score
   */
  private calculateContentScore(prd: PRDDocument): number {
    let score = 0;
    const maxScore = 100;

    // Overview and objectives (20 points)
    if (prd.overview && prd.overview.length > 50) score += 10;
    if (prd.objectives && prd.objectives.length > 0) score += 10;

    // User analysis (20 points)
    if (prd.targetUsers && prd.targetUsers.length > 0) score += 10;
    if (prd.userJourney && prd.userJourney.length > 50) score += 10;

    // Features (30 points)
    if (prd.features && prd.features.length > 0) score += 15;
    if (prd.features?.some((f) => f.userStories.length > 0)) score += 15;

    // Technical requirements (15 points)
    if (prd.technicalRequirements && prd.technicalRequirements.length > 0) score += 15;

    // Project planning (15 points)
    if (prd.timeline && prd.timeline.length > 0) score += 5;
    if (prd.milestones && prd.milestones.length > 0) score += 5;
    if (prd.successMetrics && prd.successMetrics.length > 0) score += 5;

    return Math.min(score, maxScore);
  }

  /**
   * Identify missing elements in PRD
   */
  private identifyMissingElements(prd: PRDDocument): string[] {
    const missing: string[] = [];

    if (!prd.overview || prd.overview.length < 50) {
      missing.push("Detailed project overview");
    }

    if (!prd.targetUsers || prd.targetUsers.length === 0) {
      missing.push("User personas");
    }

    if (!prd.features || prd.features.length === 0) {
      missing.push("Feature requirements");
    }

    if (!prd.technicalRequirements || prd.technicalRequirements.length === 0) {
      missing.push("Technical requirements");
    }

    if (!prd.successMetrics || prd.successMetrics.length === 0) {
      missing.push("Success metrics and KPIs");
    }

    return missing;
  }

  /**
   * Generate recommendations for PRD improvement
   */
  private generateRecommendations(prd: PRDDocument, missingElements: string[]): string[] {
    const recommendations: string[] = [];

    if (missingElements.includes("User personas")) {
      recommendations.push(
        "Add detailed user personas with goals, pain points, and technical levels"
      );
    }

    if (missingElements.includes("Feature requirements")) {
      recommendations.push("Define specific features with user stories and acceptance criteria");
    }

    if (prd.features?.some((f) => !f.userStories || f.userStories.length === 0)) {
      recommendations.push("Add user stories for all features");
    }

    if (missingElements.includes("Success metrics and KPIs")) {
      recommendations.push("Define measurable success criteria and key performance indicators");
    }

    return recommendations;
  }

  /**
   * Identify quality issues in PRD
   */
  private identifyQualityIssues(prd: PRDDocument): string[] {
    const issues: string[] = [];

    // Check for vague or unclear descriptions
    if (prd.overview && prd.overview.length < 100) {
      issues.push("Project overview is too brief and may lack important details");
    }

    // Check for missing priorities
    if (prd.features?.some((f) => !f.priority)) {
      issues.push("Some features are missing priority levels");
    }

    // Check for missing complexity estimates
    if (prd.features?.some((f) => !f.estimatedComplexity)) {
      issues.push("Some features are missing complexity estimates");
    }

    return issues;
  }

  /**
   * Increment version number
   */
  private incrementVersion(currentVersion: string): string {
    const parts = currentVersion.split(".");
    if (parts.length === 3) {
      const patch = parseInt(parts[2], 10) + 1;
      return `${parts[0]}.${parts[1]}.${patch}`;
    }
    return currentVersion;
  }
}
