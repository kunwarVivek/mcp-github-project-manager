import { ProjectRequiredError } from "../../domain/errors";
import { PROJECT_ID } from "../../env";

/** The server's default project node id (`PROJECT_ID`), or undefined when none is configured. */
export function defaultProjectId(): string | undefined {
  return PROJECT_ID || undefined;
}

/**
 * The one default-project resolution: the explicit `projectId` when given, else the
 * server's `PROJECT_ID`. Throws {@link ProjectRequiredError} (`PROJECT_REQUIRED`) with neither.
 */
export function resolveProjectId(requested?: string | null): string {
  const projectId = requested || defaultProjectId();
  if (!projectId) throw new ProjectRequiredError();
  return projectId;
}
