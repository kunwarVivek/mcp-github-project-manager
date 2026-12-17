import { describe, expect, it } from "vitest";
import { ResourceStatus, ResourceType } from "../../../../../domain/resource-types";
import type { Issue, Milestone, Project, Sprint } from "../../../../../domain/types";
import { issueSchema } from "../../../../../infrastructure/tools/compound/tools/manage_issues/schema";
import { milestoneSchema } from "../../../../../infrastructure/tools/compound/tools/manage_milestones/schema";
import { projectSchema } from "../../../../../infrastructure/tools/compound/tools/manage_project/schema";
import { sprintSchema } from "../../../../../infrastructure/tools/compound/tools/manage_sprints/schema";

/**
 * The detail view of an action returns its domain entity. The published schema rejects unknown
 * keys, so a field added to a domain type without a schema entry breaks every call that returns
 * it. Each fixture sets EVERY optional field of its domain type (the annotation makes the compiler
 * demand the field list) and must satisfy the strict entity schema.
 */
describe("domain entities fit their published output schema", () => {
  const stamps = { createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" };

  it("Issue", () => {
    const issue: Required<Issue> = {
      id: "I_1",
      number: 1,
      title: "t",
      description: "d",
      status: ResourceStatus.ACTIVE,
      assignees: ["a"],
      labels: ["l"],
      milestoneId: "M_1",
      url: "https://github.com/o/r/issues/1",
      issueTypeName: "Bug",
      issueTypeId: "IT_1",
      blockedBy: [2],
      blocking: [3],
      projectIds: ["PVT_1"],
      ...stamps,
    };
    expect(issueSchema.strict().safeParse(issue).error?.issues ?? []).toEqual([]);
  });

  it("Milestone", () => {
    const milestone: Required<Milestone> = {
      id: "M_1",
      number: 1,
      title: "t",
      description: "d",
      dueDate: "2026-02-01T00:00:00Z",
      status: ResourceStatus.ACTIVE,
      url: "https://github.com/o/r/milestone/1",
      progress: { percent: 50, complete: 1, total: 2 },
      ...stamps,
    };
    expect(milestoneSchema.strict().safeParse(milestone).error?.issues ?? []).toEqual([]);
  });

  it("Project", () => {
    const project: Required<Project> = {
      id: "PVT_1",
      type: ResourceType.PROJECT,
      title: "t",
      description: "d",
      owner: "o",
      number: 1,
      url: "https://github.com/orgs/o/projects/1",
      fields: [],
      views: [],
      closed: false,
      status: ResourceStatus.ACTIVE,
      visibility: "private",
      version: 1,
      ...stamps,
    };
    expect(projectSchema.strict().safeParse(project).error?.issues ?? []).toEqual([]);
  });

  it("Sprint", () => {
    const sprint: Required<Sprint> = {
      id: "S_1",
      title: "t",
      description: "d",
      startDate: "2026-01-01",
      endDate: "2026-01-14",
      status: ResourceStatus.ACTIVE,
      issues: ["1"],
      projectId: "PVT_1",
      ...stamps,
    };
    expect(sprintSchema.strict().safeParse(sprint).error?.issues ?? []).toEqual([]);
  });
});
