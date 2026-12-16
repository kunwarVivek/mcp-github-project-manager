import { AGENT_FIELDS } from "../../domain/agent-orchestration-types";

/**
 * The one way a board read (snapshot, claim pool, assignment, heartbeat) asks a project
 * item for its field values.
 *
 * `fieldValues(first: N)` returns the values that are SET on the item, in an order GitHub
 * chooses. A board with more than N set fields silently drops the rest, and when the
 * dropped one is `agent_claimed_by` a claimed task looks free: two agents work the same
 * issue (GH-10). Fields the logic depends on are therefore read by NAME
 * (`fieldValueByName`, aliased), which no page size can drop; the generic page is capped at
 * GitHub's maximum and a page that still overflows is flagged, never ignored.
 */

/** GitHub's maximum page size for a connection. */
export const BOARD_FIELD_VALUES_PAGE_SIZE = 100;

/** A field value as the by-name selection and the generic page return it. */
export interface BoardFieldValue {
  field?: { name?: string } | null;
  text?: string | null;
  number?: number | null;
  /** Single-select option name. */
  name?: string | null;
}

/** The inline fragments that carry a field's value, whatever its type. */
const VALUE_FRAGMENTS = `... on ProjectV2ItemFieldTextValue { text } ... on ProjectV2ItemFieldNumberValue { number } ... on ProjectV2ItemFieldSingleSelectValue { name }`;

/** The text/number/single-select value fragments of the generic page, each selecting its field name. */
export const BOARD_PAGE_VALUE_FRAGMENTS = `
                ... on ProjectV2ItemFieldTextValue { field { ... on ProjectV2Field { name } } text }
                ... on ProjectV2ItemFieldNumberValue { field { ... on ProjectV2Field { name } } number }
                ... on ProjectV2ItemFieldSingleSelectValue { field { ... on ProjectV2SingleSelectField { name } } name }`;

/** The GraphQL alias a field is read under. */
function fieldAlias(fieldName: string): string {
  return `f_${fieldName.replace(/\W/g, "_")}`;
}

/** Aliased by-name reads of `fieldNames`: the selection to put inside a project item. */
export function namedFieldsSelection(fieldNames: readonly string[]): string {
  return fieldNames
    .map((name) => `${fieldAlias(name)}: fieldValueByName(name: "${name}") { ${VALUE_FRAGMENTS} }`)
    .join("\n            ");
}

/** The claim fields every board reader reads by name. */
export const CLAIM_FIELD_NAMES = [AGENT_FIELDS.CLAIMED_BY, AGENT_FIELDS.STATUS] as const;

/**
 * The selection to put inside a project item: the claim fields by name plus the capped
 * `fieldValues` page. `valueFragments` are the inline fragments the caller needs for the
 * generic page (each must select `field { ... name }`).
 */
export function boardItemFieldsSelection(
  valueFragments: string = BOARD_PAGE_VALUE_FRAGMENTS,
  extraNames: readonly string[] = []
): string {
  return `${namedFieldsSelection([...CLAIM_FIELD_NAMES, ...extraNames])}
            fieldValues(first: ${BOARD_FIELD_VALUES_PAGE_SIZE}) {
              pageInfo { hasNextPage }
              nodes {
                ${valueFragments}
              }
            }`;
}

/** A project item as a board query returns it (the parts the field readers look at). */
export interface BoardItemFieldsNode {
  fieldValues?: {
    pageInfo?: { hasNextPage?: boolean } | null;
    nodes: Array<BoardFieldValue | null>;
  } | null;
}

/**
 * One field's value on an item: the by-name read wins, the page is the fallback for a
 * response that carries no alias. `undefined` when the field is not set.
 */
export function readNamedField(
  node: BoardItemFieldsNode,
  fieldName: string
): BoardFieldValue | undefined {
  const aliased = (node as Record<string, unknown>)[fieldAlias(fieldName)];
  if (aliased !== undefined) return (aliased as BoardFieldValue | null) ?? undefined;
  return node.fieldValues?.nodes.find((value) => value?.field?.name === fieldName) ?? undefined;
}

/** The claim state of one item. */
export interface BoardClaimFields {
  /** Agent id in `agent_claimed_by`; absent when unclaimed. */
  claimedBy?: string;
  /** `agent_status` option name, if set. */
  status?: string;
  /**
   * The item had more set field values than one page holds. The claim fields above are
   * still exact when the query asked for them by name; any other field read from the page
   * may be missing.
   */
  truncated: boolean;
}

/** The claimant and board status of one item. */
export function readBoardClaimFields(node: BoardItemFieldsNode): BoardClaimFields {
  const claimedBy = readNamedField(node, AGENT_FIELDS.CLAIMED_BY)?.text;
  const status = readNamedField(node, AGENT_FIELDS.STATUS)?.name;
  return {
    ...(claimedBy ? { claimedBy } : {}),
    ...(status ? { status } : {}),
    truncated: node.fieldValues?.pageInfo?.hasNextPage === true,
  };
}
