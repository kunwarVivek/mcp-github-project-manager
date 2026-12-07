import { BaseGitHubRepository } from "./BaseRepository";

// Field names verified against GitHub's GraphQL schema:
// AddProjectV2DraftIssuePayload { projectItem }, UpdateProjectV2DraftIssuePayload { draftIssue },
// DeleteProjectV2ItemPayload { deletedItemId }. There is no deleteProjectV2DraftIssue mutation:
// a draft is deleted by deleting its project item.
const ADD_DRAFT_ISSUE_MUTATION = `
  mutation($input: AddProjectV2DraftIssueInput!) {
    addProjectV2DraftIssue(input: $input) {
      projectItem {
        id
        content {
          ... on DraftIssue {
            id
            title
            body
          }
        }
      }
    }
  }
`;

const UPDATE_DRAFT_ISSUE_MUTATION = `
  mutation($input: UpdateProjectV2DraftIssueInput!) {
    updateProjectV2DraftIssue(input: $input) {
      draftIssue {
        id
        title
        body
      }
    }
  }
`;

const DELETE_DRAFT_ITEM_MUTATION = `
  mutation($input: DeleteProjectV2ItemInput!) {
    deleteProjectV2Item(input: $input) {
      deletedItemId
    }
  }
`;

/** A GitHub Projects v2 draft issue as the product returns it. */
export interface DraftIssue {
  /** Project item id (`PVTI_…`): what convert_draft, update_item and delete_draft take. */
  itemId: string;
  /** Draft issue content id (`DI_…`): what update_draft takes. */
  draftIssueId: string;
  title: string;
  body: string;
}

interface AddDraftIssueResponse {
  addProjectV2DraftIssue: {
    projectItem: {
      id: string;
      content: { id: string; title: string; body: string };
    };
  };
}

interface UpdateDraftIssueResponse {
  updateProjectV2DraftIssue: {
    draftIssue: { id: string; title: string; body: string };
  };
}

/** GraphQL access to Projects v2 draft issues. */
export class GitHubDraftIssueRepository extends BaseGitHubRepository {
  async create(data: {
    projectId: string;
    title: string;
    body?: string;
    assigneeIds?: string[];
  }): Promise<DraftIssue> {
    const response = await this.graphql<AddDraftIssueResponse>(ADD_DRAFT_ISSUE_MUTATION, {
      input: {
        projectId: data.projectId,
        title: data.title,
        body: data.body || "",
        assigneeIds: data.assigneeIds || [],
      },
    });

    const item = response.addProjectV2DraftIssue.projectItem;
    return {
      itemId: item.id,
      draftIssueId: item.content.id,
      title: item.content.title,
      body: item.content.body,
    };
  }

  /** Update a draft by its `DI_…` id. */
  async update(data: {
    draftIssueId: string;
    title?: string;
    body?: string;
    assigneeIds?: string[];
  }): Promise<{ draftIssueId: string; title: string; body: string }> {
    const input: Record<string, unknown> = { draftIssueId: data.draftIssueId };
    if (data.title !== undefined) input.title = data.title;
    if (data.body !== undefined) input.body = data.body;
    if (data.assigneeIds !== undefined) input.assigneeIds = data.assigneeIds;

    const response = await this.graphql<UpdateDraftIssueResponse>(UPDATE_DRAFT_ISSUE_MUTATION, {
      input,
    });
    const draftIssue = response.updateProjectV2DraftIssue.draftIssue;
    return { draftIssueId: draftIssue.id, title: draftIssue.title, body: draftIssue.body };
  }

  /** Delete a draft by deleting its project item (`PVTI_…`). */
  async delete(projectId: string, itemId: string): Promise<void> {
    await this.graphql(DELETE_DRAFT_ITEM_MUTATION, { input: { projectId, itemId } });
  }
}
