import { z } from "zod";
import {
  type ListResult,
  type ListView,
  ListViewSchema,
  type NextAction,
} from "../../../../domain/contract";
import { defaultProjectId } from "../../../../services/project/default-project";
import { effectOf, effectOfCall, type SpecInput, type SpecTool } from "./spec";

/**
 * Tool-layer helpers of response contract v2 (ADR-013, ADR-015). List builders
 * (`listFromConnection`, `listFromRestPage`) and the opaque cursor live in
 * `domain/contract/paging.ts` because services build the `ListResult`; the
 * tool layer only picks the view and recommends the next calls.
 */

/**
 * The `limit` + `cursor` + `view` parameters every list action takes: the one
 * paging vocabulary. Spread into a list action's `z.strictObject`.
 */
export function pagingInput(options: { defaultLimit?: number; maxLimit?: number } = {}) {
  const maxLimit = options.maxLimit ?? 100;
  return {
    limit: z
      .number()
      .int()
      .min(1)
      .max(maxLimit)
      .default(Math.min(options.defaultLimit ?? 30, maxLimit))
      .describe(`Items per page (1-${maxLimit})`),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe("`pageInfo.nextCursor` of the previous page; omit for the first page"),
    view: ListViewSchema.default("summary").describe(
      "summary: curated fields (default); detail: full entities"
    ),
  };
}

/** The entity in the requested view: `toSummary(entity)` for `summary`, the entity itself for `detail`. */
export function project<E, S>(view: ListView, entity: E, toSummary: (entity: E) => S): E | S {
  return view === "detail" ? entity : toSummary(entity);
}

/** A list result re-projected into `view`. The envelope (paging, total, truncation) is untouched. */
export function projectList<E, S>(
  result: ListResult<E>,
  view: ListView,
  toSummary: (entity: E) => S
): ListResult<E | S> {
  return {
    ...result,
    items: result.items.map((item) => project(view, item, toSummary)),
    view,
  };
}

/**
 * A recommended follow-up call. The effect comes from the target tool's spec
 * and the arguments are validated against its schema now, so a recommendation
 * that would fail when an agent follows it fails the test that produces it.
 */
export function nextAction<T extends SpecTool>(
  tool: T,
  call: SpecInput<T["specs"]>,
  reason: string
): NextAction {
  const { action, ...given } = call as { action: string } & Record<string, unknown>;
  const declared = effectOf(tool, action);
  if (declared === undefined) throw new Error(`${tool.name} has no action '${action}'`);
  // The server fills the default project in, so a follow-up that names it need not.
  const { projectId, ...rest } = given;
  const args =
    tool.projectDefaulted.has(action) && projectId !== undefined && projectId === defaultProjectId()
      ? rest
      : given;
  const parsed = tool.schema.safeParse({ action, ...args });
  if (!parsed.success) {
    throw new Error(`nextAction ${tool.name}.${action} has invalid args: ${parsed.error.message}`);
  }
  return {
    tool: tool.name,
    args: { action, ...args },
    effect: effectOfCall(declared, args),
    reason,
  };
}
