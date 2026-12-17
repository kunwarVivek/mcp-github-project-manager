import { z } from "zod";

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** A GitHub repository coordinate. Comparison is case-insensitive (GitHub is). */
export const RepoRefSchema = z.object({
  owner: z.string().regex(OWNER_PATTERN, "invalid GitHub owner"),
  repo: z
    .string()
    .regex(REPO_PATTERN, "invalid GitHub repository name")
    .refine((r) => r !== "." && r !== "..", "invalid GitHub repository name"),
});
export type RepoRef = z.infer<typeof RepoRefSchema>;

/** Parses `owner/repo`; `undefined` when malformed. */
export function parseRepoRef(input: string): RepoRef | undefined {
  const parts = input.trim().split("/");
  if (parts.length !== 2) return undefined;
  const parsed = RepoRefSchema.safeParse({ owner: parts[0], repo: parts[1] });
  return parsed.success ? parsed.data : undefined;
}

export function formatRepoRef(ref: RepoRef): string {
  return `${ref.owner}/${ref.repo}`;
}

export function sameRepo(a: RepoRef, b: RepoRef): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

/**
 * Allow-list entry: `owner/repo` (exact) or `owner/*` (every repo of an owner).
 * An allow-list is a list of entries; an EMPTY list allows nothing (the caller
 * adds the configured default repo explicitly).
 */
export const RepoAllowListEntrySchema = z.string().refine((entry) => {
  const [owner, repo, ...rest] = entry.split("/");
  if (rest.length > 0 || owner === undefined || repo === undefined) return false;
  if (!OWNER_PATTERN.test(owner)) return false;
  return repo === "*" || RepoRefSchema.shape.repo.safeParse(repo).success;
}, "allow-list entry must be 'owner/repo' or 'owner/*'");
export const RepoAllowListSchema = z.array(RepoAllowListEntrySchema);
export type RepoAllowList = z.infer<typeof RepoAllowListSchema>;

export function isRepoAllowed(allowList: RepoAllowList, ref: RepoRef): boolean {
  const owner = ref.owner.toLowerCase();
  const repo = ref.repo.toLowerCase();
  return allowList.some((entry) => {
    const [entryOwner, entryRepo] = entry.toLowerCase().split("/");
    return entryOwner === owner && (entryRepo === "*" || entryRepo === repo);
  });
}

/** Refusal code for a `projectId` (or project `owner`) outside the owners a caller may address. */
export const PROJECT_NOT_ALLOWED_CODE = "PROJECT_NOT_ALLOWED";

/**
 * The owners whose projects a caller may address: the configured owner plus every owner named in
 * the repository allow-list (`owner/repo` and `owner/*` alike). Distinct, case-insensitive,
 * configured owner first.
 */
export function allowedProjectOwners(configuredOwner: string, allowList: RepoAllowList): string[] {
  const seen = new Set<string>();
  const owners: string[] = [];
  for (const owner of [configuredOwner, ...allowList.map((entry) => entry.split("/")[0] ?? "")]) {
    const key = owner.toLowerCase();
    if (owner === "" || seen.has(key)) continue;
    seen.add(key);
    owners.push(owner);
  }
  return owners;
}
