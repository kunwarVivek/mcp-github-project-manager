/**
 * The one way a board read asks GitHub to select a project's items: the `query` argument of
 * `ProjectV2.items`, written in the project filter syntax
 * (https://docs.github.com/en/issues/planning-and-tracking-with-projects/customizing-views-in-your-project/filtering-projects).
 *
 * What the syntax does, checked against github.com with read-only `items(query:)` probes:
 * - `label:"a","b"` selects the items that have ANY of the labels (`label:a,b` is the same); a
 *   repeated qualifier (`label:a label:b`) is AND. Quoting is how a value with spaces is written.
 * - Matching is case-insensitive, and `*` is a wildcard even inside quotes (`label:"ta*"` selects
 *   `task`): a value can only select MORE than its label, never fewer.
 * - A comma inside quotes is part of the value (`label:"task,epic"` selected nothing).
 * - No way to write a `"` inside a value was found (`label:"ta\"sk"` selected nothing), and a
 *   filter is never refused: a malformed one selects nothing or is read leniently (`label:"task`
 *   selected `task`, `label:"task"x` nothing).
 * - The rows come back in board order; a 38 KB filter is not truncated.
 *
 * The selection is eventually consistent (see `ClaimPool.fetchPool`); a caller still judges
 * every row it gets on the live data the row carries.
 */

/**
 * A label name that goes into a filter inside double quotes and means exactly itself: letters,
 * digits and single spaces / `_ . : / -` between them. Anything else (a quote, a comma, `*`, a
 * leading `-` or `@`, non-ASCII) is a character the filter has no verified way to take literally.
 * `..` is the filter's range operator and two spaces in a row are not kept by every reader.
 */
const FILTERABLE_LABEL = /^(?!.*(?:\.\.| {2}))[A-Za-z0-9](?:[A-Za-z0-9 _.:/-]*[A-Za-z0-9])?$/;

/**
 * The filter that selects the items carrying ANY of `labels`, or `undefined` when there is none
 * to send: no labels, or one the filter cannot take literally (the caller then reads without a
 * filter; leaving that label out would select fewer items than the labels ask for).
 */
export function anyLabelFilter(labels: readonly string[] | undefined): string | undefined {
  if (!labels?.length || !labels.every((name) => FILTERABLE_LABEL.test(name))) return undefined;
  return `label:${labels.map((name) => `"${name}"`).join(",")}`;
}
