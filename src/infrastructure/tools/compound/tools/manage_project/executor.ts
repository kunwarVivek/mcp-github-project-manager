import type { Project } from "../../../../../domain/types";
import { ProjectFieldSetup } from "../../../../agent/ProjectFieldSetup";
import {
  executeFilterProjectItems,
  executeUpdateItemPosition,
} from "../../../project-advanced-tools";
import { executeCloseProject, executeReopenProject } from "../../../project-lifecycle-tools";
import {
  executeLinkProjectToRepository,
  executeLinkProjectToTeam,
  executeListLinkedRepositories,
  executeListLinkedTeams,
  executeUnlinkProjectFromRepository,
  executeUnlinkProjectFromTeam,
} from "../../../project-linking-tools";
import {
  executeCopyProjectFromTemplate,
  executeListOrganizationTemplates,
  executeMarkProjectAsTemplate,
  executeUnmarkProjectAsTemplate,
} from "../../../project-template-tools";
import { createGitHubFactory } from "../../../tool-factory";
import { need, unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { route, routePaged } from "../../shared/routing";
import { toPlain } from "../../shared/serialization";
import { getPMS } from "../../shared/services";
import type { ManageProjectArgs } from "./schema";

export function executeManageProject(args: ManageProjectArgs): Promise<unknown> {
  return withIdempotency("manage_project", args, dispatchManageProject);
}

/** `closed`/`status` of a `project.update`: true closes, false reopens, undefined leaves it. */
function requestedProjectClosedState(rest: {
  closed?: boolean;
  status?: string;
}): boolean | undefined {
  if (rest.closed !== undefined) return rest.closed;
  if (rest.status === undefined) return undefined;
  if (rest.status === "closed") return true;
  if (rest.status === "active" || rest.status === "open") return false;
  throw new Error('status for manage_project update must be "active" or "closed"');
}

async function dispatchManageProject(
  args: Omit<ManageProjectArgs, "idempotencyKey">
): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_project", action);

  switch (action) {
    // ── Projects ─────────────────────────────────────────────────
    case "create":
      return toPlain(
        await svc.projects.createProject({
          title: req(rest.title, "title"),
          shortDescription: rest.shortDescription ?? rest.description,
          owner: rest.owner,
          visibility: rest.visibility,
        })
      );
    case "update": {
      const projectId = req(rest.projectId, "projectId");
      const closed = requestedProjectClosedState(rest);
      const fields = {
        title: rest.title,
        description: rest.description ?? rest.shortDescription,
        visibility: rest.visibility,
      };
      const hasFields = Object.values(fields).some((value) => value !== undefined);
      if (!hasFields && closed === undefined) {
        throw new Error(
          "manage_project update needs at least one of title, description (or shortDescription), visibility, closed or status"
        );
      }
      let project: Project | undefined;
      if (hasFields) project = await svc.projects.updateProject({ projectId, ...fields });
      if (closed === true) project = await svc.projects.closeProject(projectId);
      else if (closed === false) project = await svc.projects.reopenProject(projectId);
      return toPlain(project);
    }
    case "delete":
      return toPlain(
        await svc.projects.deleteProject({ projectId: req(rest.projectId, "projectId") })
      );
    case "list":
      return toPlain(await svc.projects.listProjects(rest.status ?? "active", rest.limit ?? 10));
    case "get":
      return toPlain(await svc.projects.getProject(req(rest.projectId, "projectId")));

    // ── Readme / fields / views ──────────────────────────────────
    case "get_readme":
      return toPlain(
        await svc.templates.getProjectReadme({ projectId: req(rest.projectId, "projectId") })
      );
    case "update_readme":
      return toPlain(
        await svc.templates.updateProjectReadme({
          projectId: req(rest.projectId, "projectId"),
          readme: req(rest.readme, "readme"),
        })
      );
    case "create_field":
      return toPlain(
        await svc.templates.createProjectField({
          projectId: req(rest.projectId, "projectId"),
          name: req(rest.name, "name"),
          type: req(rest.type, "type"),
          options: rest.options,
        })
      );
    case "list_fields":
      return toPlain(
        await svc.templates.listProjectFields({ projectId: req(rest.projectId, "projectId") })
      );
    case "update_field":
      return toPlain(
        await svc.templates.updateProjectField({
          projectId: req(rest.projectId, "projectId"),
          fieldId: req(rest.fieldId, "fieldId"),
          name: rest.name,
          options: rest.options,
        })
      );
    case "create_view":
      return toPlain(
        await svc.templates.createProjectView({
          projectId: req(rest.projectId, "projectId"),
          name: req(rest.name, "name"),
          layout: rest.layout ?? "table",
        })
      );
    case "list_views":
      return toPlain(
        await svc.templates.listProjectViews({
          projectId: req(rest.projectId, "projectId"),
          name: rest.name,
          viewId: rest.viewId,
        })
      );
    case "update_view":
      return toPlain(
        await svc.templates.updateProjectView({
          projectId: req(rest.projectId, "projectId"),
          viewId: req(rest.viewId, "viewId"),
          name: rest.name,
          layout: rest.layout,
        })
      );
    case "delete_view":
      return toPlain(
        await svc.templates.deleteProjectView({
          projectId: req(rest.projectId, "projectId"),
          viewId: req(rest.viewId, "viewId"),
        })
      );

    // ── Items ────────────────────────────────────────────────────
    case "add_item":
      return toPlain(
        await svc.linking.addProjectItem({
          projectId: req(rest.projectId, "projectId"),
          contentId: req(rest.contentId, "contentId"),
          contentType: req(rest.contentType, "contentType"),
        })
      );
    case "remove_item":
      return toPlain(
        await svc.linking.removeProjectItem({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
        })
      );
    case "list_items":
      return toPlain(
        await svc.linking.listProjectItems({
          projectId: req(rest.projectId, "projectId"),
          limit: rest.limit,
        })
      );
    case "archive_item":
      return toPlain(
        await svc.linking.archiveProjectItem({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
        })
      );
    case "unarchive_item":
      return toPlain(
        await svc.linking.unarchiveProjectItem({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
        })
      );

    // ── Field values ─────────────────────────────────────────────
    case "set_field_value":
      return toPlain(
        await svc.fieldValues.setFieldValue({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
          fieldId: req(rest.fieldId, "fieldId"),
          value: rest.value,
        })
      );
    case "get_field_value":
      return toPlain(
        await svc.fieldValues.getFieldValue({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
          fieldId: req(rest.fieldId, "fieldId"),
        })
      );
    case "clear_field_value":
      return toPlain(
        await svc.fieldValues.clearFieldValue({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
          fieldId: req(rest.fieldId, "fieldId"),
        })
      );

    // ── Standalone executors — lifecycle ──────────────────────────
    case "close":
      return route(executeCloseProject, rest);
    case "reopen":
      return route(executeReopenProject, rest);

    // ── Standalone executors — templates ──────────────────────────
    case "mark_as_template":
      return route(executeMarkProjectAsTemplate, rest);
    case "unmark_as_template":
      return route(executeUnmarkProjectAsTemplate, rest);
    case "copy_from_template":
      return route(executeCopyProjectFromTemplate, rest);
    case "list_templates":
      return routePaged(executeListOrganizationTemplates, rest);

    // ── Standalone executors — linking ────────────────────────────
    case "link_to_repo":
      return route(executeLinkProjectToRepository, rest);
    case "unlink_from_repo":
      return route(executeUnlinkProjectFromRepository, rest);
    case "link_to_team":
      return route(executeLinkProjectToTeam, rest);
    case "unlink_from_team":
      return route(executeUnlinkProjectFromTeam, rest);
    case "list_linked_repos":
      return routePaged(executeListLinkedRepositories, rest);
    case "list_linked_teams":
      return routePaged(executeListLinkedTeams, rest);

    // ── Standalone executors — advanced ──────────────────────────
    case "update_item_position":
      return route(executeUpdateItemPosition, rest);
    case "filter_items":
      return routePaged(executeFilterProjectItems, rest);

    // ── Agent field setup ────────────────────────────────────────
    case "setup_agent_fields": {
      const factory = createGitHubFactory();
      const setup = new ProjectFieldSetup(factory);
      return setup.ensureFields(req(rest.projectId, "projectId"));
    }

    // ── Project access (roles / collaborators) ───────────────────
    case "set_collaborators": {
      const collaborators = req(rest.collaborators, "collaborators");
      if (collaborators.length === 0) {
        throw new Error("collaborators is required for set_collaborators");
      }
      return toPlain(
        await svc.projects.setProjectCollaborators({
          projectId: req(rest.projectId, "projectId"),
          org: rest.org,
          collaborators,
        })
      );
    }

    default:
      unknownAction("manage_project", action);
  }
}
