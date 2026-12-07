import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** A release as `list` shows it by default (`view: "summary"`). */
export const releaseSummarySchema = z.object({
  id: z.number().int(),
  tagName: z.string(),
  name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  publishedAt: z.string().nullable(),
  url: z.string(),
});

export const releaseDetailSchema = releaseSummarySchema.extend({
  body: z.string(),
  targetCommitish: z.string(),
  createdAt: z.string(),
  author: z.string(),
  assetCount: z.number().int(),
});

const releaseId = z.number().int().positive().describe("Numeric release ID (see `list`)");

const releaseFields = {
  name: z.string().optional().describe("Release title"),
  body: z.string().optional().describe("Release notes (markdown)"),
  draft: z.boolean().optional().describe("Keep the release unpublished"),
  prerelease: z.boolean().optional().describe("Mark as a prerelease"),
};

const createRelease = defineAction({
  name: "create",
  effect: "write",
  summary: "Create a release for a git tag (creating the tag when it does not exist) and return it",
  input: z.strictObject({
    ...repoScopeInput,
    tagName: z.string().min(1).describe("Git tag the release is based on"),
    targetCommitish: z
      .string()
      .optional()
      .describe(
        "Branch or commit SHA to tag when the tag does not exist (default: default branch)"
      ),
    ...releaseFields,
    generateReleaseNotes: z.boolean().optional().describe("Let GitHub generate the release notes"),
  }),
  output: actionOutcomeSchema(releaseDetailSchema),
});

const listReleases = defineAction({
  name: "list",
  effect: "read",
  summary: "List the repository's releases, newest first, one page at a time",
  input: z.strictObject({
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([releaseSummarySchema, releaseDetailSchema])),
});

const getRelease = defineAction({
  name: "get",
  effect: "read",
  summary: "Get one release in full (notes, target commit, author, asset count)",
  input: z.strictObject({ ...repoScopeInput, releaseId }),
  output: releaseDetailSchema,
});

const updateRelease = defineAction({
  name: "update",
  effect: "write",
  summary: "Change a release's tag, title, notes, draft or prerelease flag and return it",
  input: z.strictObject({
    ...repoScopeInput,
    releaseId,
    tagName: z.string().min(1).optional().describe("Move the release to another tag"),
    targetCommitish: z.string().optional().describe("Commit-ish for a tag that does not exist yet"),
    ...releaseFields,
  }),
  output: actionOutcomeSchema(releaseDetailSchema),
});

const deleteRelease = defineAction({
  name: "delete",
  effect: "destructive",
  summary:
    "Delete a release (its git tag is kept); `dryRun` reports the release that would be deleted",
  input: z.strictObject({
    ...repoScopeInput,
    releaseId,
    dryRun: z.boolean().default(false).describe("Only report what would be deleted"),
  }),
  output: actionOutcomeSchema(
    z.object({ deleted: z.boolean(), dryRun: z.boolean(), release: releaseDetailSchema })
  ),
});

const getLatest = defineAction({
  name: "get_latest",
  effect: "read",
  summary:
    "Get the latest published release; ok with `state.hasRelease: false` when the repository has none",
  input: z.strictObject({ ...repoScopeInput }),
  output: actionOutcomeSchema(releaseDetailSchema),
});

export const manageReleasesTool = defineSpecTool("manage_releases", [
  createRelease,
  listReleases,
  getRelease,
  updateRelease,
  deleteRelease,
  getLatest,
] as const);

export const manageReleasesSchema = manageReleasesTool.schema;

export type ManageReleasesArgs = z.infer<typeof manageReleasesSchema>;
