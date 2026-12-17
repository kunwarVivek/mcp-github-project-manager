import { AGENT_FIELDS } from "../../domain/agent-orchestration-types";
import { ClaimLostError } from "../../domain/claim-state-machine";
import {
  type BoardItemFieldsNode,
  CLAIM_FIELD_NAMES,
  namedFieldsSelection,
  readBoardClaimFields,
  readNamedField,
} from "../github/board-item-fields";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import { projectFieldUnionSelection } from "../github/project-field-fragments";

/**
 * The ONE place that reads and writes the claim fields of a board item: `agent_status`,
 * `agent_claimed_by`, `agent_claimed_at`, the hot heartbeat fields and `Status Entered At`.
 *
 * The registry (`claims.json`) decides who holds an issue; the board only shows it. The
 * claim lifecycle, the review workflow, the reaper, the heartbeat store and the work-
 * product writer all project onto the board through this gateway, so the field map, the
 * write batching and the clear/set rules exist once.
 */

/** A project field as the board lists it. */
export interface BoardField {
  id: string;
  name: string;
  dataType: string;
  options?: Array<{ id: string; name: string }>;
}

/** A single-select option with the presentation a field setup has to write back. */
export interface DetailedFieldOption {
  id?: string;
  name?: string | null;
  description?: string | null;
  color?: string | null;
}

/** A project field as the raw listing returns it (members of the field union without an id or name are corrupt). */
export interface ListedField {
  id?: string;
  name?: string;
  dataType?: string;
  options?: Array<DetailedFieldOption | null> | null;
}

/** One field write on a board item: set `text`, set `number`, select `optionId`, or (none of them) clear. */
export interface FieldWrite {
  fieldId: string;
  text?: string;
  number?: number;
  optionId?: string;
}

/** The project lacks a field the claim has to write. */
export class MissingAgentFieldError extends Error {
  readonly missing: string[];
  readonly projectId: string;

  constructor(projectId: string, missing: string[]) {
    super(
      `Project ${projectId} is missing the field${missing.length > 1 ? "s" : ""} ${missing.join(", ")}. ` +
        `Run agent_manage with action "setup_fields" and projectId "${projectId}" to provision ` +
        `${missing.length > 1 ? "them" : "it"} (additive: existing fields are untouched), then retry.`
    );
    this.name = "MissingAgentFieldError";
    this.missing = missing;
    this.projectId = projectId;
  }
}

/** The board status a claim ends in. */
export type EndedClaimStatus = "unclaimed" | "completed" | "review";

/** The project's number field a task's estimate lives in (the unit of `actualPoints`). */
export const ESTIMATE_FIELD = "Estimate";

/** A board item of one issue with the claim fields it carries. */
export interface BoardClaimItem {
  id: string;
  projectId: string;
  /** `agent_claimed_by`, if set. */
  claimant?: string;
  /** `agent_status` option name, if set. */
  status?: string;
  /** `agent_claimed_at`, if set. */
  claimedAt?: string;
  /** `agent_started_at`, if set. */
  startedAt?: string;
  /** The item's `Estimate` number, if set. */
  estimate?: number;
}

/** The registry's record of who holds an issue, as far as picking the board item needs. */
export interface ClaimRecordRef {
  agentId: string;
  itemId?: string;
}

/** How long a project's field ids are trusted before they are read again. */
const FIELD_MAP_TTL_MS = 5 * 60_000;

/** Fields read per project: GitHub's maximum page, so an agent field is never beyond it. */
const PROJECT_FIELDS_PAGE_SIZE = 100;

/** Board items of one issue read at once (an issue sits on a handful of boards). */
const ISSUE_ITEMS_PAGE_SIZE = 20;

/**
 * Project field ids and options by project: stable between setups. Process-wide because
 * the tool executors build their services per call: a per-instance cache would never be
 * hit by the next checkout, heartbeat or release.
 */
const fieldMaps = new Map<string, { map: Map<string, BoardField>; expiresAt: number }>();

/** Field reads on their way by project: a caller that needs the map meanwhile joins the read. */
const fieldMapReads = new Map<string, Promise<Map<string, BoardField>>>();

/** Drop every cached field map (tests). */
export function clearBoardFieldMaps(): void {
  fieldMaps.clear();
  fieldMapReads.clear();
}

function listFieldsQuery(optionSelection: string): string {
  return `
  query($projectId: ID!) {
    node(id: $projectId) {
      ... on ProjectV2 {
        fields(first: ${PROJECT_FIELDS_PAGE_SIZE}) {
          nodes {
            __typename
            ${projectFieldUnionSelection({ singleSelect: optionSelection })}
          }
        }
      }
    }
  }
`;
}

const LIST_FIELDS_QUERY = listFieldsQuery("options { id name }");
const LIST_FIELDS_DETAILED_QUERY = listFieldsQuery("options { id name description color }");

const ISSUE_ITEMS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        projectItems(includeArchived: true, first: ${ISSUE_ITEMS_PAGE_SIZE}) {
          nodes {
            id
            project { id }
            ${namedFieldsSelection([
              ...CLAIM_FIELD_NAMES,
              AGENT_FIELDS.CLAIMED_AT,
              AGENT_FIELDS.STARTED_AT,
              ESTIMATE_FIELD,
            ])}
          }
        }
      }
    }
  }
`;

interface IssueItemsResponse {
  repository: {
    issue: {
      projectItems: {
        nodes: Array<BoardItemFieldsNode & { id: string; project: { id: string } }>;
      };
    } | null;
  };
}

/** The `Status Entered At` write that goes with a status write; empty for a project without the field. */
export function statusEnteredWrites(
  fields: ReadonlyMap<string, BoardField>,
  enteredAt: string
): FieldWrite[] {
  const field = fields.get(AGENT_FIELDS.STATUS_ENTERED_AT);
  return field ? [{ fieldId: field.id, text: enteredAt }] : [];
}

export class BoardGateway {
  constructor(private readonly factory: GitHubRepositoryFactory) {}

  /**
   * Every field of the project with its single-select options in full (description and
   * color), uncached: what a field setup reconciles against.
   *
   * @throws when GitHub does not return the project's fields.
   */
  async listFieldsDetailed(projectId: string): Promise<ListedField[]> {
    const resp = await this.factory.graphql<{ node: { fields: { nodes: ListedField[] } } | null }>(
      LIST_FIELDS_DETAILED_QUERY,
      { projectId }
    );
    const fields = resp.node?.fields.nodes;
    if (!fields) throw new Error(`Unable to inspect project fields for project ${projectId}.`);
    return fields;
  }

  /**
   * Project fields by name; cached for a few minutes. A read already on its way answers the
   * caller too, so a claim can start it while another request is in flight (`fresh` always reads
   * again: it follows a setup that changed the fields, which an earlier read may predate).
   */
  loadFieldMap(projectId: string, fresh = false): Promise<Map<string, BoardField>> {
    const cached = fieldMaps.get(projectId);
    if (!fresh && cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.map);
    const pending = fresh ? undefined : fieldMapReads.get(projectId);
    if (pending) return pending;
    const read: Promise<Map<string, BoardField>> = this.readFieldMap(projectId).finally(() => {
      if (fieldMapReads.get(projectId) === read) fieldMapReads.delete(projectId);
    });
    fieldMapReads.set(projectId, read);
    return read;
  }

  private async readFieldMap(projectId: string): Promise<Map<string, BoardField>> {
    const resp = await this.factory.graphql<{
      node: { fields: { nodes: BoardField[] } } | null;
    }>(LIST_FIELDS_QUERY, { projectId });
    const map = new Map((resp.node?.fields.nodes ?? []).map((f) => [f.name, f]));
    fieldMaps.set(projectId, { map, expiresAt: Date.now() + FIELD_MAP_TTL_MS });
    return map;
  }

  /**
   * Apply every field write to one board item in ONE request (the mutations of a document
   * run in order). A failure drops the cached field map: the ids it holds may be stale.
   */
  async writeItemFields(
    projectId: string,
    itemId: string,
    writes: readonly FieldWrite[],
    aliasPrefix = "w"
  ): Promise<void> {
    if (writes.length === 0) return;
    const declarations: string[] = [];
    const mutations: string[] = [];
    const variables: Record<string, string | number> = { projectId, itemId };
    writes.forEach((write, i) => {
      variables[`f${i}`] = write.fieldId;
      const alias = `${aliasPrefix}${i}`;
      if (write.number !== undefined) {
        variables[`v${i}`] = write.number;
        declarations.push(`$f${i}: ID!, $v${i}: Float!`);
        mutations.push(
          `${alias}: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${i}, value: { number: $v${i} } }) { projectV2Item { id } }`
        );
        return;
      }
      const value = write.text ?? write.optionId;
      if (value !== undefined) {
        const key = write.text !== undefined ? "text" : "singleSelectOptionId";
        variables[`v${i}`] = value;
        declarations.push(`$f${i}: ID!, $v${i}: String!`);
        mutations.push(
          `${alias}: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${i}, value: { ${key}: $v${i} } }) { projectV2Item { id } }`
        );
      } else {
        declarations.push(`$f${i}: ID!`);
        mutations.push(
          `${alias}: clearProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${i} }) { projectV2Item { id } }`
        );
      }
    });
    try {
      await this.factory.graphql(
        `mutation($projectId: ID!, $itemId: ID!, ${declarations.join(", ")}) {\n${mutations.join("\n")}\n}`,
        variables
      );
    } catch (error) {
      fieldMaps.delete(projectId);
      fieldMapReads.delete(projectId);
      throw error;
    }
  }

  /**
   * Project the registry's claim onto the board item: one request carries every field write.
   * The registry's compare-and-swap already decided who holds the issue, so there is no read
   * before or after the write to race against.
   *
   * A work claim of an item that has no `startedAt` yet also writes `agent_started_at`: the
   * first claim starts the work and later claims (a re-claim after a rejection, a withdrawn
   * submission) keep it. A reviewer's claim never writes it. `startedAt` is the value the caller
   * already holds for the item, so no read is needed here.
   *
   * @returns the project's fields, so the first heartbeat of the task needs no field read.
   * @throws {MissingAgentFieldError} when the project has no heartbeat field: it cannot carry
   *   hot state, and silently skipping it would let reclaim treat live work as stale.
   */
  async projectClaim(
    item: { id: string; projectId: string },
    claim: {
      agentId: string;
      claimedAt: string;
      kind: "work" | "review";
      startedAt: string | undefined;
    }
  ): Promise<BoardField[]> {
    const { projectId } = item;
    let fields = await this.loadFieldMap(projectId);
    // A cached map predates a field setup: read the project's fields once more.
    if (!fields.has(AGENT_FIELDS.HEARTBEAT_AT)) fields = await this.loadFieldMap(projectId, true);

    const heartbeatField = fields.get(AGENT_FIELDS.HEARTBEAT_AT);
    if (!heartbeatField) throw new MissingAgentFieldError(projectId, [AGENT_FIELDS.HEARTBEAT_AT]);

    const writes: FieldWrite[] = [];
    const claimedByField = fields.get(AGENT_FIELDS.CLAIMED_BY);
    if (claimedByField) writes.push({ fieldId: claimedByField.id, text: claim.agentId });
    const claimedAtField = fields.get(AGENT_FIELDS.CLAIMED_AT);
    if (claimedAtField) writes.push({ fieldId: claimedAtField.id, text: claim.claimedAt });
    const startedAtField = fields.get(AGENT_FIELDS.STARTED_AT);
    if (startedAtField && claim.kind === "work" && claim.startedAt === undefined) {
      writes.push({ fieldId: startedAtField.id, text: claim.claimedAt });
    }
    // Reclaim reads staleness from the item, so a claim that has not beaten yet must already carry a heartbeat.
    writes.push({ fieldId: heartbeatField.id, text: claim.claimedAt });
    // A reviewer's claim leaves the item in 'review': the work is still awaiting its verdict.
    const statusField = fields.get(AGENT_FIELDS.STATUS);
    const inProgress = statusField?.options?.find((o) => o.name === "in_progress");
    if (claim.kind === "work" && statusField && inProgress) {
      writes.push(
        { fieldId: statusField.id, optionId: inProgress.id },
        ...statusEnteredWrites(fields, claim.claimedAt)
      );
    }

    await this.writeItemFields(projectId, item.id, writes);
    return [...fields.values()];
  }

  /**
   * Clear the claim and the hot fields of one board item and set its status, so a board never
   * shows a finished task as freshly beating. Work handed over for review keeps a timestamp in
   * claimed-at (with no claimant): the review wait is measured from the hand-over.
   * `agent_started_at` is never cleared: it is the work's start for claim-to-close measures.
   */
  async clearClaim(
    projectId: string,
    itemId: string,
    newStatus: EndedClaimStatus,
    now: () => string = () => new Date().toISOString()
  ): Promise<void> {
    const fields = await this.loadFieldMap(projectId);
    const writes: FieldWrite[] = [];
    for (const name of [
      AGENT_FIELDS.CLAIMED_BY,
      AGENT_FIELDS.CLAIMED_AT,
      AGENT_FIELDS.HEARTBEAT_AT,
      AGENT_FIELDS.PROGRESS,
    ]) {
      const field = fields.get(name);
      if (!field) continue;
      writes.push(
        name === AGENT_FIELDS.CLAIMED_AT && newStatus === "review"
          ? { fieldId: field.id, text: now() }
          : { fieldId: field.id }
      );
    }

    const statusField = fields.get(AGENT_FIELDS.STATUS);
    const option = statusField?.options?.find((o) => o.name === newStatus);
    if (statusField && option) {
      writes.push(
        { fieldId: statusField.id, optionId: option.id },
        ...statusEnteredWrites(fields, now())
      );
    }

    await this.writeItemFields(projectId, itemId, writes);
  }

  /**
   * Stamp `Status Entered At` on an item whose status was just written outside the claim
   * paths (a direct field write). A project without the field is left as it is.
   */
  async stampStatusEntered(
    projectId: string,
    itemId: string,
    now: () => string = () => new Date().toISOString()
  ): Promise<void> {
    const fields = await this.loadFieldMap(projectId);
    await this.writeItemFields(projectId, itemId, statusEnteredWrites(fields, now()), "s");
  }

  /** Every board item of the issue with the claim fields it carries. */
  async readClaimItems(issueNumber: number): Promise<BoardClaimItem[]> {
    const config = this.factory.getConfig();
    const resp = await this.factory.graphql<IssueItemsResponse>(ISSUE_ITEMS_QUERY, {
      owner: config.owner,
      repo: config.repo,
      number: issueNumber,
    });
    return (resp.repository.issue?.projectItems.nodes ?? []).map((node) => {
      const claim = readBoardClaimFields(node);
      const claimedAt = readNamedField(node, AGENT_FIELDS.CLAIMED_AT)?.text;
      const startedAt = readNamedField(node, AGENT_FIELDS.STARTED_AT)?.text;
      const estimate = readNamedField(node, ESTIMATE_FIELD)?.number;
      return {
        id: node.id,
        projectId: node.project.id,
        ...(claim.claimedBy ? { claimant: claim.claimedBy } : {}),
        ...(claim.status ? { status: claim.status } : {}),
        ...(claimedAt ? { claimedAt } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(typeof estimate === "number" ? { estimate } : {}),
      };
    });
  }

  /** The `agent_status` on the issue's first board item, if it has one. */
  async readBoardStatus(issueNumber: number): Promise<string | undefined> {
    return (await this.readClaimItems(issueNumber))[0]?.status;
  }

  /** Whether the issue is claimed on a board other than `selectedItemId`'s (one small request). */
  async claimedOnAnotherBoard(issueNumber: number, selectedItemId: string): Promise<boolean> {
    return (await this.readClaimItems(issueNumber)).some(
      (item) => item.id !== selectedItemId && item.claimant !== undefined
    );
  }

  /**
   * Where `issueNumber`'s claim lives on the boards, as seen by `holders`.
   *
   * The registry claim names the holder and the board item it was projected onto; the board's
   * `agent_claimed_by` is checked too, so a claim that only exists on a board (it predates the
   * registry claim, or the registry write was lost) is attributed correctly. With nobody holding
   * the issue the item the claim was recorded on (else the first one) is returned, so a status
   * write is still applied idempotently.
   *
   * @throws {ClaimLostError} when the registry claim or a board item's `agent_claimed_by` names
   *   an agent that is not one of `holders`.
   */
  pickClaimItem(
    issueNumber: number,
    holders: readonly string[],
    record: ClaimRecordRef | undefined,
    items: readonly BoardClaimItem[]
  ): { id: string; projectId: string; startedAt?: string; estimate?: number } | undefined {
    if (record && !holders.includes(record.agentId)) {
      throw new ClaimLostError(issueNumber, record.agentId);
    }

    let chosen = items.find(
      (node) => node.claimant !== undefined && holders.includes(node.claimant)
    );
    if (!chosen) {
      const foreign = items.find((node) => node.claimant !== undefined);
      if (foreign?.claimant !== undefined) throw new ClaimLostError(issueNumber, foreign.claimant);
      chosen = items.find((node) => node.id === record?.itemId) ?? items[0];
    }
    return chosen
      ? {
          id: chosen.id,
          projectId: chosen.projectId,
          ...(chosen.startedAt === undefined ? {} : { startedAt: chosen.startedAt }),
          ...(chosen.estimate === undefined ? {} : { estimate: chosen.estimate }),
        }
      : undefined;
  }

  /** The board item a work product is stamped on: the issue's first item, the time its claim began and its first work start. */
  async readWorkItem(
    issueNumber: number
  ): Promise<
    { id: string; projectId: string; claimedAt?: string; startedAt?: string } | undefined
  > {
    const first = (await this.readClaimItems(issueNumber))[0];
    if (!first) return undefined;
    const claimedAt =
      first.claimedAt && !Number.isNaN(new Date(first.claimedAt).getTime())
        ? first.claimedAt
        : undefined;
    return {
      id: first.id,
      projectId: first.projectId,
      ...(claimedAt ? { claimedAt } : {}),
      ...(first.startedAt ? { startedAt: first.startedAt } : {}),
    };
  }

  /** Write the work product's branch and PR number onto its board item (fields the project lacks are skipped). */
  async writeWorkProductFields(
    item: { id: string; projectId: string },
    product: { branch?: string; prNumber?: number | null }
  ): Promise<void> {
    const fields = await this.loadFieldMap(item.projectId);
    const writes: FieldWrite[] = [];
    const branchField = fields.get(AGENT_FIELDS.WORK_BRANCH);
    if (product.branch && branchField)
      writes.push({ fieldId: branchField.id, text: product.branch });
    const prField = fields.get(AGENT_FIELDS.PR_NUMBER);
    if (product.prNumber != null && prField) {
      writes.push({ fieldId: prField.id, number: product.prNumber });
    }
    await this.writeItemFields(item.projectId, item.id, writes);
  }
}
