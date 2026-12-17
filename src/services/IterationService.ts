import { ResourceNotFoundError, ResourceType } from "../domain/resource-types";
import type { CustomField, ProjectItem } from "../domain/types";
import type { FieldValueService } from "./FieldValueService";
import type { ProjectLinkingService } from "./ProjectLinkingService";
import type { ProjectTemplateService } from "./ProjectTemplateService";
import { safeCall } from "./utils/safeCall";

/** Outcome of assigning project items to an iteration; `success` is true only when every item was assigned. */
export interface IterationAssignment {
  success: boolean;
  assignedCount: number;
  assignedItemIds: string[];
  failed: Array<{ itemId: string; reason: string }>;
}

const DAY_MS = 86_400_000;

const toIterationRecord = (iter: IterationRecord): IterationRecord => ({
  id: iter.id,
  title: iter.title,
  startDate: iter.startDate,
  duration: iter.duration,
});

type IterationRecord = { id: string; title: string; startDate: string; duration: number };

/** The iteration covering `at`: an iteration occupies `[startDate, startDate + duration days)` in UTC. */
function iterationContaining(iterations: readonly IterationRecord[], at: Date) {
  for (const iteration of iterations) {
    const startMs = new Date(iteration.startDate).getTime();
    const endMs = startMs + iteration.duration * DAY_MS;
    if (at.getTime() >= startMs && at.getTime() < endMs) {
      return {
        id: iteration.id,
        title: iteration.title,
        startDate: iteration.startDate,
        // The last instant of the iteration's last day, as `Sprint.endDate` reports it.
        endDate: new Date(endMs - 1).toISOString(),
        duration: iteration.duration,
      };
    }
  }
  return null;
}

/**
 * Service for managing GitHub Projects v2 iterations (sprints/cycles).
 *
 * Handles:
 * - Getting iteration configuration (duration, start day, iterations list)
 * - Finding the current active iteration
 * - Getting items assigned to a specific iteration
 * - Finding which iteration a date falls into
 * - Assigning items to iterations
 *
 * Iterations are a built-in field type in GitHub Projects v2 that allow
 * time-boxed work management similar to sprints.
 *
 * Can be instantiated directly with its sub-services or via dependency injection.
 */
export class IterationService {
  private readonly fieldValueService: FieldValueService;
  private readonly templateService: ProjectTemplateService;
  private readonly linkingService: ProjectLinkingService;

  constructor(
    fieldValueService: FieldValueService,
    templateService: ProjectTemplateService,
    linkingService: ProjectLinkingService
  ) {
    this.fieldValueService = fieldValueService;
    this.templateService = templateService;
    this.linkingService = linkingService;
  }

  async getIterationConfiguration(data: { projectId: string; fieldName?: string }): Promise<{
    fieldId: string;
    fieldName: string;
    duration: number;
    startDay: number;
    /** Active and upcoming iterations. */
    iterations: IterationRecord[];
    /** Iterations that have ended; GitHub reports them apart from `iterations`. */
    completedIterations: IterationRecord[];
  }> {
    return safeCall(async () => {
      const fields = await this.templateService.listProjectFields({ projectId: data.projectId });
      const iterationField = fields.find(
        (f: CustomField) => f.type === "iteration" && (!data.fieldName || f.name === data.fieldName)
      );

      if (!iterationField) {
        throw new ResourceNotFoundError(ResourceType.FIELD, data.fieldName || "iteration field");
      }

      if (!iterationField.config) {
        throw new Error("Invalid iteration field configuration");
      }

      return {
        fieldId: iterationField.id,
        fieldName: iterationField.name,
        duration: iterationField.config.iterationDuration || 14,
        startDay: iterationField.config.iterationStart
          ? new Date(iterationField.config.iterationStart).getDay()
          : 1,
        iterations: (iterationField.config.iterations || []).map(toIterationRecord),
        completedIterations: (iterationField.config.completedIterations || []).map(
          toIterationRecord
        ),
      };
    });
  }

  async getCurrentIteration(data: { projectId: string; fieldName?: string }): Promise<{
    id: string;
    title: string;
    startDate: string;
    endDate: string;
    duration: number;
  } | null> {
    return safeCall(async () => {
      const config = await this.getIterationConfiguration(data);
      return iterationContaining(config.iterations, new Date());
    });
  }

  async getIterationItems(data: {
    projectId: string;
    iterationId: string;
    limit?: number;
  }): Promise<{ items: Array<{ id: string; title: string; type: string; status?: string }> }> {
    return safeCall(async () => {
      const items = await this.linkingService.listProjectItems({
        projectId: data.projectId,
        limit: data.limit || 50,
      });

      const iterationItems = items.filter((item: ProjectItem) => {
        const fieldValues = item.fieldValues || {};
        return Object.values(fieldValues).some((v) => v === data.iterationId);
      });

      return {
        items: iterationItems.map((item: ProjectItem) => ({
          id: item.id,
          title: "Untitled",
          type: item.contentType,
          status: undefined,
        })),
      };
    });
  }

  async getIterationByDate(data: { projectId: string; date: string; fieldName?: string }): Promise<{
    id: string;
    title: string;
    startDate: string;
    endDate: string;
    duration: number;
  } | null> {
    return safeCall(async () => {
      const config = await this.getIterationConfiguration(data);
      // A past date lies in a completed iteration, which GitHub lists apart from the active ones.
      return iterationContaining(
        [...config.iterations, ...config.completedIterations],
        new Date(data.date)
      );
    });
  }

  async assignItemsToIteration(data: {
    projectId: string;
    itemIds: string[];
    iterationId: string;
    fieldName?: string;
  }): Promise<IterationAssignment> {
    return safeCall(async () => {
      const fields = await this.templateService.listProjectFields({ projectId: data.projectId });
      const iterationField = fields.find(
        (f: CustomField) => f.type === "iteration" && (!data.fieldName || f.name === data.fieldName)
      );

      if (!iterationField) {
        throw new ResourceNotFoundError(ResourceType.FIELD, data.fieldName || "iteration field");
      }

      // Refuse an unknown sprint before any per-item write: the field config read above already
      // lists the iterations (active, upcoming and completed).
      const known = [
        ...(iterationField.config?.iterations ?? []),
        ...(iterationField.config?.completedIterations ?? []),
      ];
      if (!known.some((iteration) => iteration.id === data.iterationId)) {
        throw new ResourceNotFoundError(ResourceType.SPRINT, data.iterationId);
      }

      const assignedItemIds: string[] = [];
      const failed: Array<{ itemId: string; reason: string }> = [];

      for (const itemId of data.itemIds) {
        try {
          await this.fieldValueService.setFieldValue({
            projectId: data.projectId,
            itemId: itemId,
            fieldId: iterationField.id,
            value: { iterationId: data.iterationId },
          });
          assignedItemIds.push(itemId);
        } catch (error) {
          failed.push({ itemId, reason: error instanceof Error ? error.message : String(error) });
        }
      }

      return {
        success: failed.length === 0,
        assignedCount: assignedItemIds.length,
        assignedItemIds,
        failed,
      };
    });
  }
}
