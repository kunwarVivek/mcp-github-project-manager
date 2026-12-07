import type { AITask } from "../../../domain/ai-types";
import type { TaskGenerationService } from "../../TaskGenerationService";
import type { PRDStore, StoredPRD } from "./PRDStore";
import { type AIResponseMeta, withAIMeta } from "./response-meta";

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
  async generateTasks(params: {
    prd: string | number;
    maxTasks?: number;
    includeSubtasks?: boolean;
  }): Promise<StoredPRDTasks> {
    const { value, meta } = await withAIMeta(async () => {
      const source = await this.store.read(params.prd);
      const tasks = await this.tasks.generateTasksFromPRD({
        prd: source.markdown,
        maxTasks: params.maxTasks,
        includeSubtasks: params.includeSubtasks,
      });
      return { source, tasks };
    });
    return { ...value, meta };
  }
}
