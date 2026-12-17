import { beforeEach, describe, expect, it, type Mocked, vi } from "vitest";
import { DomainError } from "../../../domain/errors";
import { ResourceType } from "../../../domain/resource-types";
import type { CustomField, ProjectItem } from "../../../domain/types";
import type { FieldValueService } from "../../../services/FieldValueService";
import { IterationService } from "../../../services/IterationService";
import type { ProjectLinkingService } from "../../../services/ProjectLinkingService";
import type { ProjectTemplateService } from "../../../services/ProjectTemplateService";
import { must } from "../../helpers/must";

vi.mock("../../../services/FieldValueService");
vi.mock("../../../services/ProjectTemplateService");
vi.mock("../../../services/ProjectLinkingService");

describe("IterationService", () => {
  let service: IterationService;
  let mockFieldValueService: Mocked<FieldValueService>;
  let mockTemplateService: Mocked<ProjectTemplateService>;
  let mockLinkingService: Mocked<ProjectLinkingService>;

  const projectId = "PVT_proj1";

  const now = new Date();
  // An iteration that spans today
  const todayStart = new Date(now);
  todayStart.setDate(todayStart.getDate() - 3);
  const todayStartStr = todayStart.toISOString().split("T")[0];

  // A past iteration
  const pastStart = new Date(now);
  pastStart.setDate(pastStart.getDate() - 30);
  const pastStartStr = pastStart.toISOString().split("T")[0];

  // A future iteration
  const futureStart = new Date(now);
  futureStart.setDate(futureStart.getDate() + 20);
  const futureStartStr = futureStart.toISOString().split("T")[0];

  const iterationField: CustomField = {
    id: "PVTF_iter",
    name: "Sprint",
    type: "iteration",
    config: {
      iterationDuration: 14,
      iterationStart: todayStartStr,
      iterations: [
        { id: "iter-past", title: "Sprint 1", startDate: pastStartStr, duration: 14 },
        { id: "iter-current", title: "Sprint 2", startDate: todayStartStr, duration: 14 },
        { id: "iter-future", title: "Sprint 3", startDate: futureStartStr, duration: 14 },
      ],
    },
  };

  const nonIterationField: CustomField = {
    id: "PVTF_status",
    name: "Status",
    type: "single_select",
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockFieldValueService = { setFieldValue: vi.fn() } as unknown as Mocked<FieldValueService>;
    mockTemplateService = {
      listProjectFields: vi.fn(),
    } as unknown as Mocked<ProjectTemplateService>;
    mockLinkingService = { listProjectItems: vi.fn() } as unknown as Mocked<ProjectLinkingService>;

    service = new IterationService(mockFieldValueService, mockTemplateService, mockLinkingService);
  });

  describe("getIterationConfiguration", () => {
    it("should return iteration config from project fields", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([
        nonIterationField,
        iterationField,
      ]);

      const result = await service.getIterationConfiguration({ projectId });

      expect(result.fieldId).toBe("PVTF_iter");
      expect(result.fieldName).toBe("Sprint");
      expect(result.duration).toBe(14);
      expect(result.iterations).toHaveLength(3);
      expect(result.iterations[0].id).toBe("iter-past");
    });

    it("should filter by fieldName when provided", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([
        nonIterationField,
        iterationField,
      ]);

      const result = await service.getIterationConfiguration({
        projectId,
        fieldName: "Sprint",
      });

      expect(result.fieldId).toBe("PVTF_iter");
    });

    it("should throw when no iteration field found", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([nonIterationField]);

      await expect(service.getIterationConfiguration({ projectId })).rejects.toThrow(DomainError);
    });

    it("should throw when iteration field has no config", async () => {
      const noConfigField: CustomField = { id: "PVTF_x", name: "Sprint", type: "iteration" };
      mockTemplateService.listProjectFields.mockResolvedValueOnce([noConfigField]);

      await expect(service.getIterationConfiguration({ projectId })).rejects.toThrow();
    });

    it("should default duration to 14 when not specified", async () => {
      const minimalField: CustomField = {
        id: "PVTF_x",
        name: "Sprint",
        type: "iteration",
        config: { iterations: [] },
      };
      mockTemplateService.listProjectFields.mockResolvedValueOnce([minimalField]);

      const result = await service.getIterationConfiguration({ projectId });
      expect(result.duration).toBe(14);
    });
  });

  describe("getCurrentIteration", () => {
    it("should return the current iteration", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([iterationField]);

      const result = await service.getCurrentIteration({ projectId });

      expect(result).not.toBeNull();
      expect(must(result, "iteration").id).toBe("iter-current");
      expect(must(result, "iteration").title).toBe("Sprint 2");
      expect(must(result, "iteration").duration).toBe(14);
    });

    it("should return null when no iteration covers today", async () => {
      const gapField: CustomField = {
        id: "PVTF_iter",
        name: "Sprint",
        type: "iteration",
        config: {
          iterationDuration: 7,
          iterations: [{ id: "iter-past", title: "Old", startDate: pastStartStr, duration: 7 }],
        },
      };
      mockTemplateService.listProjectFields.mockResolvedValueOnce([gapField]);

      const result = await service.getCurrentIteration({ projectId });
      expect(result).toBeNull();
    });
  });

  describe("getIterationItems", () => {
    it("should return items matching the iteration ID", async () => {
      const items: ProjectItem[] = [
        {
          id: "item-1",
          contentId: "c1",
          contentType: ResourceType.ISSUE,
          projectId,
          fieldValues: { PVTF_iter: "iter-current" },
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-02T00:00:00Z",
        },
        {
          id: "item-2",
          contentId: "c2",
          contentType: ResourceType.PULL_REQUEST,
          projectId,
          fieldValues: { PVTF_iter: "iter-past" },
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-02T00:00:00Z",
        },
      ];
      mockLinkingService.listProjectItems.mockResolvedValueOnce(items);

      const result = await service.getIterationItems({
        projectId,
        iterationId: "iter-current",
      });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe("item-1");
    });

    it("should return empty array when no items match", async () => {
      mockLinkingService.listProjectItems.mockResolvedValueOnce([]);

      const result = await service.getIterationItems({
        projectId,
        iterationId: "iter-none",
      });

      expect(result.items).toEqual([]);
    });
  });

  describe("getIterationByDate", () => {
    it("should return the iteration that contains the given date", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([iterationField]);

      // Use a date within the current iteration window
      const targetDate = new Date(todayStart);
      targetDate.setDate(targetDate.getDate() + 1);

      const result = await service.getIterationByDate({
        projectId,
        date: targetDate.toISOString(),
      });

      expect(result).not.toBeNull();
      expect(must(result, "iteration").id).toBe("iter-current");
    });

    describe("iteration boundaries (UTC day granularity)", () => {
      const field = (
        iterations: Array<{ id: string; startDate: string; duration: number }>,
        completedIterations: Array<{ id: string; startDate: string; duration: number }> = []
      ): CustomField => ({
        id: "PVTIF_iter",
        name: "Sprint",
        type: "iteration",
        config: {
          iterationDuration: 14,
          iterations: iterations.map((i) => ({ title: i.id, ...i })),
          completedIterations: completedIterations.map((i) => ({ title: i.id, ...i })),
        },
      });
      const idOn = async (date: string, f: CustomField) => {
        mockTemplateService.listProjectFields.mockResolvedValueOnce([f]);
        const found = await service.getIterationByDate({ projectId, date });
        return found?.id ?? null;
      };

      it("a date equal to an iteration's start day belongs to it", async () => {
        const f = field([{ id: "cur", startDate: "2026-12-17", duration: 13 }]);
        expect(await idOn("2026-12-17", f)).toBe("cur");
      });

      it("the last day of an iteration belongs to it, the day after belongs to the next", async () => {
        const f = field([
          { id: "a", startDate: "2026-12-17", duration: 14 },
          { id: "b", startDate: "2026-12-31", duration: 14 },
        ]);
        expect(await idOn("2026-12-30", f)).toBe("a");
        expect(await idOn("2026-12-30T23:59:59Z", f)).toBe("a");
        expect(await idOn("2026-12-31", f)).toBe("b");
      });

      it("a date in a completed iteration finds that iteration", async () => {
        const f = field(
          [{ id: "cur", startDate: "2026-12-17", duration: 14 }],
          [{ id: "old", startDate: "2026-12-03", duration: 14 }]
        );
        expect(await idOn("2026-12-05", f)).toBe("old");
      });

      it("get_config lists completed iterations apart from the active ones", async () => {
        mockTemplateService.listProjectFields.mockResolvedValueOnce([
          field(
            [{ id: "cur", startDate: "2026-12-17", duration: 14 }],
            [{ id: "old", startDate: "2026-12-03", duration: 14 }]
          ),
        ]);
        const config = await service.getIterationConfiguration({ projectId });
        expect(config.iterations.map((i) => i.id)).toEqual(["cur"]);
        expect(config.completedIterations.map((i) => i.id)).toEqual(["old"]);
      });
    });

    it("should return null for a date not in any iteration", async () => {
      const gapField: CustomField = {
        id: "PVTF_iter",
        name: "Sprint",
        type: "iteration",
        config: { iterations: [] },
      };
      mockTemplateService.listProjectFields.mockResolvedValueOnce([gapField]);

      const result = await service.getIterationByDate({
        projectId,
        date: "2099-01-01",
      });

      expect(result).toBeNull();
    });
  });

  describe("assignItemsToIteration", () => {
    it("should assign multiple items and return count", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([iterationField]);
      mockFieldValueService.setFieldValue.mockResolvedValue({ success: true, message: "ok" });

      const result = await service.assignItemsToIteration({
        projectId,
        itemIds: ["item-1", "item-2"],
        iterationId: "iter-current",
      });

      expect(result).toEqual({
        success: true,
        assignedCount: 2,
        assignedItemIds: ["item-1", "item-2"],
        failed: [],
      });
      expect(mockFieldValueService.setFieldValue).toHaveBeenCalledTimes(2);
    });

    it("should continue on individual item failure and report it, not claim success", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([iterationField]);
      mockFieldValueService.setFieldValue
        .mockRejectedValueOnce(new Error("fail"))
        .mockResolvedValueOnce({ success: true, message: "ok" });

      const result = await service.assignItemsToIteration({
        projectId,
        itemIds: ["bad-item", "good-item"],
        iterationId: "iter-current",
      });

      // A partial failure is not a success: the failing item is named with its reason.
      expect(result).toEqual({
        success: false,
        assignedCount: 1,
        assignedItemIds: ["good-item"],
        failed: [{ itemId: "bad-item", reason: "fail" }],
      });
    });

    it("should return success false when all items fail", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([iterationField]);
      mockFieldValueService.setFieldValue.mockRejectedValue(new Error("fail"));

      const result = await service.assignItemsToIteration({
        projectId,
        itemIds: ["bad-1", "bad-2"],
        iterationId: "iter-current",
      });

      expect(result).toEqual({
        success: false,
        assignedCount: 0,
        assignedItemIds: [],
        failed: [
          { itemId: "bad-1", reason: "fail" },
          { itemId: "bad-2", reason: "fail" },
        ],
      });
    });

    it("refuses an unknown sprint before writing any item", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([iterationField]);

      await expect(
        service.assignItemsToIteration({
          projectId,
          itemIds: ["item-1", "item-2"],
          iterationId: "0a1b2c3d",
        })
      ).rejects.toThrow(/not found/);
      expect(mockFieldValueService.setFieldValue).not.toHaveBeenCalled();
    });

    it("should throw when no iteration field is found", async () => {
      mockTemplateService.listProjectFields.mockResolvedValueOnce([nonIterationField]);

      await expect(
        service.assignItemsToIteration({
          projectId,
          itemIds: ["item-1"],
          iterationId: "iter-1",
        })
      ).rejects.toThrow(DomainError);
    });
  });
});
