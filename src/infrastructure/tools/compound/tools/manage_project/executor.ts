import { type ActionOutcome, failedOutcome, okOutcome } from "../../../../../domain/contract";
import { GitHubApiError, ResourceNotFoundError } from "../../../../../domain/errors";
import type {
  LinkedRepository,
  LinkedTeam,
  OrganizationTemplate,
} from "../../../../../domain/project-template-linking-types";
import { ResourceType } from "../../../../../domain/resource-types";
import type { CustomField, Project, ProjectItem, ProjectView } from "../../../../../domain/types";
import { ProjectItemService } from "../../../../../services/ProjectItemService";
import {
  type FilteredProjectItem,
  ProjectSearchService,
} from "../../../../../services/ProjectSearchService";
import { ToolFailure } from "../../../../../services/utils/ErrorMapper";
import { OWNER_NOT_ORGANIZATION } from "../../../../github/repositories/GitHubProjectTemplateRepository";
import { createGitHubFactory } from "../../../tool-factory";
import { nextAction, projectList } from "../../shared/contract";
import { refusable, unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { getProjectScopeGuard } from "../../shared/runtime";
import { toPlain } from "../../shared/serialization";
import { getPMS, getRepoFactory } from "../../shared/services";
import { getProjectNextAction, type ManageProjectArgs, manageProjectTool } from "./schema";

type Args<A extends ManageProjectArgs["action"]> = Extract<ManageProjectArgs, { action: A }>;

const toProjectSummary = ({ id, number, title, status, url }: Project) => ({
  id,
  number,
  title,
  ...(status !== undefined ? { status } : {}),
  url,
});

const toFieldSummary = ({ id, name, type }: CustomField) => ({ id, name, type });

const toViewSummary = ({ id, name, layout }: ProjectView) => ({ id, name, layout });

const toItemSummary = ({ id, contentId, contentType, title, fieldValuesByName }: ProjectItem) => ({
  id,
  contentId,
  contentType,
  ...(title !== undefined ? { title } : {}),
  ...(fieldValuesByName !== undefined ? { fields: fieldValuesByName } : {}),
});

/** A detail item: the summary plus the fields the schema adds; `fieldValuesByName` is the summary's `fields`. */
const toItemDetail = (item: ProjectItem) => ({
  ...toItemSummary(item),
  projectId: item.projectId,
  fieldValues: item.fieldValues,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
});

const toFilteredItemSummary = ({ id, type, contentId, title, state }: FilteredProjectItem) => ({
  id,
  type,
  contentId,
  title,
  state,
});

const toTemplateSummary = ({ id, number, title, url }: OrganizationTemplate) => ({
  id,
  number,
  title,
  url,
});

const toLinkedRepoSummary = ({ nameWithOwner, url }: LinkedRepository) => ({ nameWithOwner, url });

const toLinkedTeamSummary = ({ slug, name }: LinkedTeam) => ({ slug, name });

/** The organization an action targets: the one given, else the configured owner. */
const orgOf = (org: string | undefined): string => org ?? createGitHubFactory().getConfig().owner;

export function executeManageProject(args: ManageProjectArgs): Promise<unknown> {
  if (args.action === "create_field") {
    return withIdempotency("manage_project", args, (rest) =>
      createField(rest as Args<"create_field">)
    );
  }
  return dispatchManageProject(args);
}

/**
 * Runs a template action. A project GitHub cannot flag (a user-owned one: GraphQL `UNPROCESSABLE`,
 * classified VALIDATION_FAILED by the error handler) and an unknown project id are refusals.
 */
function templateFlag<T>(fn: () => Promise<T>): Promise<T | ActionOutcome<never>> {
  return refusable(fn, {
    NOT_FOUND: {
      code: "NOT_FOUND",
      hint: "Check the project id (manage_project list shows the ids of this owner's projects)",
    },
    VALIDATION_FAILED: {
      code: "VALIDATION_FAILED",
      hint: "Only organization-owned projects can be templates; a user-owned project cannot be flagged",
    },
  });
}

/**
 * Runs a template action that looks `owner` up as an organization. A user login is a refusal
 * (VALIDATION_FAILED naming the owner), not an unknown id; an unknown project id stays NOT_FOUND.
 */
async function organizationTemplates<T>(
  owner: string,
  fn: () => Promise<T>
): Promise<T | ActionOutcome<never>> {
  try {
    return await fn();
  } catch (error) {
    const cause = error instanceof ToolFailure ? error.cause : error;
    if (cause instanceof GitHubApiError && cause.details?.reason === OWNER_NOT_ORGANIZATION) {
      return failedOutcome("VALIDATION_FAILED", {
        state: {
          message: cause.message,
          hint: `Project templates need an organization owner and "${owner}" is not an organization: pass an organization login(\`org\` for list_templates, \`targetOwner\` for copy_from_template).`,
        },
      });
    }
    throw error;
  }
}

/** Teams exist only for organization projects: a user-owned project is VALIDATION_FAILED, not an empty list. */
async function organizationProjectTeams<T>(
  fn: () => Promise<T>
): Promise<T | ActionOutcome<never>> {
  try {
    return await fn();
  } catch (error) {
    const cause = error instanceof ToolFailure ? error.cause : error;
    if (cause instanceof GitHubApiError && cause.details?.reason === OWNER_NOT_ORGANIZATION) {
      return failedOutcome("VALIDATION_FAILED", {
        state: {
          message: cause.message,
          hint: "Teams can be linked only to organization-owned projects; this project belongs to a user.",
        },
      });
    }
    throw error;
  }
}

async function createField(args: Args<"create_field">): Promise<ActionOutcome<CustomField>> {
  const field = await getPMS().templates.createProjectField({
    projectId: args.projectId,
    name: args.name,
    type: args.type,
    options: args.options,
  });
  return okOutcome(toPlain(field), {
    nextActions: [
      nextAction(
        manageProjectTool,
        { action: "list_fields", projectId: args.projectId },
        "See the project's fields, including the new one"
      ),
    ],
  });
}

async function updateProject(args: Args<"update">): Promise<ActionOutcome<Project>> {
  const { projectId, title, description, visibility } = args;
  if ([title, description, visibility].every((field) => field === undefined)) {
    return failedOutcome("NOTHING_TO_UPDATE", {
      state: { message: "Give at least one of title, description or visibility." },
    });
  }
  const project = await getPMS().projects.updateProject({
    projectId,
    title,
    description,
    visibility,
  });
  return okOutcome(toPlain(project), {
    nextActions: [getProjectNextAction(projectId, "Read the project back after the change")],
  });
}

/** What a `dryRun` of a removal answers: the action is described and nothing is written. */
function previewRemoval(message: string): ActionOutcome {
  return okOutcome({ success: true, message: `${message}; nothing was changed`, dryRun: true });
}

async function deleteProject(args: Args<"delete">): Promise<ActionOutcome> {
  const result = await getPMS().projects.deleteProject({
    projectId: args.projectId,
    dryRun: args.dryRun,
  });
  return okOutcome(result, {
    nextActions: result.dryRun
      ? [
          nextAction(
            manageProjectTool,
            { action: "delete", projectId: args.projectId, dryRun: false },
            "Delete the project now that the preview is acceptable"
          ),
        ]
      : [nextAction(manageProjectTool, { action: "list" }, "See the remaining projects")],
  });
}

async function addItem(args: Args<"add_item">): Promise<ActionOutcome<ProjectItem>> {
  const item = await getPMS().linking.addProjectItem({
    projectId: args.projectId,
    contentId: args.contentId,
    contentType: args.contentType,
  });
  return okOutcome(toPlain(item), {
    nextActions: [
      nextAction(
        manageProjectTool,
        { action: "list_fields", projectId: args.projectId },
        "Find the field ids to set on the new item (set_field_value)"
      ),
    ],
  });
}

async function setFieldValue(args: Args<"set_field_value">): Promise<ActionOutcome> {
  const { projectId, itemId, fieldId, value } = args;
  const result = await getPMS().fieldValues.setFieldValue({ projectId, itemId, fieldId, value });
  return okOutcome(result, {
    nextActions: [
      nextAction(
        manageProjectTool,
        { action: "get_field_value", projectId, itemId, fieldId },
        "Read the value back"
      ),
    ],
  });
}

async function dispatchManageProject(args: ManageProjectArgs): Promise<unknown> {
  const svc = getPMS();

  switch (args.action) {
    // ── Projects ─────────────────────────────────────────────────
    case "create": {
      const project = await svc.projects.createProject({
        title: args.title,
        shortDescription: args.description,
        owner: args.owner,
        visibility: args.visibility,
      });
      return okOutcome(toPlain(project), {
        nextActions: [
          nextAction(
            manageProjectTool,
            { action: "list_fields", projectId: project.id },
            "See the project's default fields before adding custom ones"
          ),
        ],
      });
    }
    case "list": {
      const page = await svc.projects.listProjectsPage({
        status: args.status,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(
        toPlain(await getProjectScopeGuard().filterProjects(page)),
        args.view,
        toProjectSummary
      );
    }
    case "get": {
      const project = await svc.projects.getProject(args.projectId);
      if (!project) throw new ResourceNotFoundError(ResourceType.PROJECT, args.projectId);
      return toPlain(project);
    }
    case "update":
      return updateProject(args);
    case "delete":
      return deleteProject(args);
    case "close":
      return okOutcome(toPlain(await svc.projects.closeProject(args.projectId)));
    case "reopen":
      return okOutcome(toPlain(await svc.projects.reopenProject(args.projectId)));

    // ── Readme / fields / views ──────────────────────────────────
    case "get_readme":
      return svc.templates.getProjectReadme({ projectId: args.projectId });
    case "update_readme":
      return okOutcome(
        await svc.templates.updateProjectReadme({
          projectId: args.projectId,
          readme: args.readme,
        })
      );
    case "create_field":
      return createField(args);
    case "list_fields": {
      const page = await svc.templates.listProjectFieldsPage({ projectId: args.projectId });
      return projectList(toPlain(page), args.view, toFieldSummary);
    }
    case "update_field":
      return okOutcome(
        toPlain(
          await svc.templates.updateProjectField({
            projectId: args.projectId,
            fieldId: args.fieldId,
            name: args.name,
            options: args.options,
          })
        )
      );
    case "create_view": {
      const view = await svc.templates.createProjectView({
        projectId: args.projectId,
        name: args.name,
        layout: args.layout ?? "table",
      });
      return okOutcome(toPlain(view), {
        nextActions: [
          nextAction(
            manageProjectTool,
            { action: "list_views", projectId: args.projectId },
            "See the project's views, including the new one"
          ),
        ],
      });
    }
    case "list_views": {
      const page = await svc.templates.listProjectViewsPage({
        projectId: args.projectId,
        name: args.name,
        viewId: args.viewId,
      });
      return projectList(toPlain(page), args.view, toViewSummary);
    }
    case "update_view":
      return okOutcome(
        toPlain(
          await svc.templates.updateProjectView({
            projectId: args.projectId,
            viewId: args.viewId,
            name: args.name,
            layout: args.layout,
          })
        )
      );
    case "delete_view":
      if (args.dryRun) {
        return previewRemoval(`Would delete view ${args.viewId} from project ${args.projectId}`);
      }
      return okOutcome(
        await svc.templates.deleteProjectView({ projectId: args.projectId, viewId: args.viewId })
      );

    // ── Items ────────────────────────────────────────────────────
    case "add_item":
      return addItem(args);
    case "remove_item":
      if (args.dryRun) {
        return previewRemoval(`Would remove item ${args.itemId} from project ${args.projectId}`);
      }
      return okOutcome(
        await svc.linking.removeProjectItem({ projectId: args.projectId, itemId: args.itemId })
      );
    case "list_items": {
      const page = await svc.linking.listProjectItemsPage({
        projectId: args.projectId,
        limit: args.limit,
        cursor: args.cursor,
      });
      const plain = toPlain(page);
      return args.view === "detail"
        ? { ...plain, items: plain.items.map(toItemDetail), view: args.view }
        : projectList(plain, args.view, toItemSummary);
    }
    case "filter_items": {
      const page = await new ProjectSearchService(createGitHubFactory()).filterProjectItemsPage({
        projectId: args.projectId,
        filter: args.filter,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toFilteredItemSummary);
    }
    case "archive_item":
      return okOutcome(
        await svc.linking.archiveProjectItem({ projectId: args.projectId, itemId: args.itemId })
      );
    case "unarchive_item":
      return okOutcome(
        await svc.linking.unarchiveProjectItem({ projectId: args.projectId, itemId: args.itemId })
      );
    case "update_item_position":
      return okOutcome(
        await new ProjectItemService(createGitHubFactory()).updateItemPosition({
          projectId: args.projectId,
          itemId: args.itemId,
          afterId: args.afterId,
        })
      );

    // ── Field values ─────────────────────────────────────────────
    case "set_field_value":
      return setFieldValue(args);
    case "get_field_value":
      return svc.fieldValues.getFieldValue({
        projectId: args.projectId,
        itemId: args.itemId,
        fieldId: args.fieldId,
      });
    case "clear_field_value":
      return okOutcome(
        await svc.fieldValues.clearFieldValue({
          projectId: args.projectId,
          itemId: args.itemId,
          fieldId: args.fieldId,
        })
      );

    // ── Templates ────────────────────────────────────────────────
    case "mark_as_template": {
      const marked = await templateFlag(() =>
        svc.templates.markProjectAsTemplate({ projectId: args.projectId })
      );
      if ("ok" in marked) return marked;
      const { id, title, url } = marked;
      return okOutcome({ id, title, isTemplate: true, url });
    }
    case "unmark_as_template": {
      const unmarked = await templateFlag(() =>
        svc.templates.unmarkProjectAsTemplate({ projectId: args.projectId })
      );
      if ("ok" in unmarked) return unmarked;
      const { id, title, url } = unmarked;
      return okOutcome({ id, title, isTemplate: false, url });
    }
    case "copy_from_template": {
      const copy = await organizationTemplates(args.targetOwner, () =>
        svc.templates.copyProjectFromTemplate({
          projectId: args.projectId,
          targetOwner: args.targetOwner,
          title: args.title,
          includeDraftIssues: args.includeDraftIssues,
        })
      );
      if ("ok" in copy) return copy;
      return okOutcome(copy, {
        nextActions: [getProjectNextAction(copy.id, "Read the new project")],
      });
    }
    case "list_templates": {
      const org = orgOf(args.org);
      const page = await organizationTemplates(org, () =>
        svc.templates.listOrganizationTemplatesPage({
          org,
          limit: args.limit,
          cursor: args.cursor,
        })
      );
      if ("ok" in page) return page;
      return projectList(page, args.view, toTemplateSummary);
    }

    // ── Linking ──────────────────────────────────────────────────
    case "link_to_repo": {
      const { owner, repo } = getRepoFactory(args).getConfig();
      const linked = await svc.linking.linkProjectToRepository({
        projectId: args.projectId,
        owner,
        repo,
      });
      return okOutcome(linked, {
        nextActions: [
          nextAction(
            manageProjectTool,
            { action: "list_linked_repos", projectId: args.projectId },
            "See every repository the project is linked to"
          ),
        ],
      });
    }
    case "unlink_from_repo": {
      const { owner, repo } = getRepoFactory(args).getConfig();
      if (args.dryRun) {
        return previewRemoval(`Would unlink ${owner}/${repo} from project ${args.projectId}`);
      }
      return okOutcome(
        await svc.linking.unlinkProjectFromRepository({ projectId: args.projectId, owner, repo })
      );
    }
    case "link_to_team": {
      const linked = await svc.linking.linkProjectToTeam({
        projectId: args.projectId,
        org: orgOf(args.org),
        teamSlug: args.teamSlug,
      });
      return okOutcome(linked, {
        nextActions: [
          nextAction(
            manageProjectTool,
            { action: "list_linked_teams", projectId: args.projectId },
            "See every team the project is linked to"
          ),
        ],
      });
    }
    case "unlink_from_team":
      if (args.dryRun) {
        return previewRemoval(`Would unlink team ${args.teamSlug} from project ${args.projectId}`);
      }
      return okOutcome(
        await svc.linking.unlinkProjectFromTeam({
          projectId: args.projectId,
          org: orgOf(args.org),
          teamSlug: args.teamSlug,
        })
      );
    case "list_linked_repos": {
      const page = await svc.linking.listLinkedRepositoriesPage({
        projectId: args.projectId,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toLinkedRepoSummary);
    }
    case "list_linked_teams": {
      const page = await organizationProjectTeams(() =>
        svc.linking.listLinkedTeamsPage({
          projectId: args.projectId,
          limit: args.limit,
          cursor: args.cursor,
        })
      );
      return "ok" in page ? page : projectList(page, args.view, toLinkedTeamSummary);
    }

    // ── Project access ───────────────────────────────────────────
    case "set_collaborators": {
      const collaborators = await svc.projects.setProjectCollaborators({
        projectId: args.projectId,
        org: args.org,
        collaborators: args.collaborators,
      });
      return okOutcome({ collaborators: toPlain(collaborators) });
    }
    default:
      return unknownAction("manage_project", (args as { action: string }).action);
  }
}
