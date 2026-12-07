import { GitHubApiError, ResourceNotFoundError } from "../../domain/errors";
import { mapErrorToMCPError } from "./ErrorMapper";

/** An expected business refusal of GitHub: a stable `code` and GitHub's own explanation. */
export interface Refusal {
  code: string;
  message: string;
}

export type Attempt<T> = { ok: true; value: T } | ({ ok: false } & Refusal);

/** GitHub's answer when a feature needs a paid plan (e.g. branch protection on a free private repo). */
const PLAN_REQUIRED_MESSAGE =
  /upgrade to github (pro|team|enterprise)|make this repository public/i;

const STATUS_CODES: Record<number, string> = {
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: "VALIDATION_FAILED",
};

/**
 * The refusal a GitHub failure stands for, or undefined when it is not a business
 * refusal (rate limit, auth failure, 5xx, network): those stay errors.
 * `overrides` renames a status for one operation (405 on merge is NOT_MERGEABLE).
 */
export function refusalOf(
  error: unknown,
  overrides: Partial<Record<number, string>> = {}
): Refusal | undefined {
  if (error instanceof ResourceNotFoundError) {
    return { code: overrides[404] ?? "NOT_FOUND", message: error.message };
  }
  if (!(error instanceof GitHubApiError) || error.status === undefined) return undefined;
  if (error.status === 403 && PLAN_REQUIRED_MESSAGE.test(error.message)) {
    return { code: "PLAN_REQUIRED", message: error.message };
  }
  const code = overrides[error.status] ?? STATUS_CODES[error.status];
  return code === undefined ? undefined : { code, message: error.message };
}

/** Runs `fn`; a business refusal becomes a typed failure, anything else is thrown in the MCP error contract. */
export async function attempt<T>(
  fn: () => Promise<T>,
  overrides: Partial<Record<number, string>> = {}
): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    const refusal = refusalOf(error, overrides);
    if (refusal) return { ok: false, ...refusal };
    throw mapErrorToMCPError(error);
  }
}
