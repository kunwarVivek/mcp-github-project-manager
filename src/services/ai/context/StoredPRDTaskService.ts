import type { AITask } from "../../../domain/ai-types";
import type { TaskGenerationService } from "../../TaskGenerationService";
import type { PRDStore, StoredPRD } from "./PRDStore";
import { type AIResponseMeta, withAIMeta } from "./response-meta";

/** Team constraints that shape a generated plan. */
export interface TaskPlanConstraints {
  maxTasks?: number;
  includeSubtasks?: boolean;
  /** Skills the team has; the plan is written for a team that can staff them. */
  teamSkills?: string[];
  /** Maximum complexity (1-10) of one task. */
  targetComplexity?: number;
}

export interface StoredPRDTasks {
  /** The PRD issue the tasks were derived from. */
  source: StoredPRD;
  tasks: AITask[];
  meta: AIResponseMeta;
}

/**
 * Task generation from a stored PRD: the PRD is referenced by issue number
 * (`"42"`) instead of pasted again. Read-only; turning the tasks into GitHub
 * issues is `materialize_tasks`.
 */
export class StoredPRDTaskService {
  constructor(
    private readonly store: PRDStore,
    private readonly tasks: TaskGenerationService
  ) {}

  /**
   * @throws PRDStoreError `INVALID_PRD_REFERENCE` / `PRD_NOT_FOUND` / `NOT_A_PRD`;
   *   AIServiceError when the model is unavailable or fails (`meta.degraded: true`).
   */
  async generateTasks(
    params: { prd: string | number } & TaskPlanConstraints
  ): Promise<StoredPRDTasks> {
    const { value, meta } = await withAIMeta(async () => {
      const source = await this.store.read(params.prd);
      const tasks = await this.tasks.generateTasksFromPRD({
        prd: source.markdown,
        maxTasks: params.maxTasks,
        includeSubtasks: params.includeSubtasks,
        teamSkills: params.teamSkills,
        targetComplexity: params.targetComplexity,
      });
      return { source, tasks };
    });
    return { ...value, meta };
  }

  /**
   * Task generation from PRD text supplied by the caller (nothing is read from GitHub).
   *
   * @throws AIServiceError when the model is unavailable or fails (`meta.degraded: true`).
   */
  async generateTasksFromContent(
    params: { prdContent: string } & TaskPlanConstraints
  ): Promise<{ tasks: AITask[]; meta: AIResponseMeta }> {
    const { value, meta } = await withAIMeta(() =>
      this.tasks.generateTasksFromPRD({
        prd: params.prdContent,
        maxTasks: params.maxTasks,
        includeSubtasks: params.includeSubtasks,
        teamSkills: params.teamSkills,
        targetComplexity: params.targetComplexity,
      })
    );
    return { tasks: value, meta };
  }
}
