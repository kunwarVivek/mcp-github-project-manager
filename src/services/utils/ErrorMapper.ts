import {
  DomainError,
  GitHubApiError,
  RateLimitError,
  ResourceNotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../domain/errors";
import { MCPErrorCode } from "../../domain/mcp-types";

/**
 * The error every service call surfaces (via `safeCall`): the legacy
 * `<code>: <message>` text for log and test compatibility, plus the original
 * failure in `cause` so the dispatcher classifies it by type, not by text.
 */
export class ToolFailure extends DomainError {
  constructor(message: string, cause: unknown) {
    super(message);
    this.cause = cause;
  }
}

function legacyMessage(error: unknown): string {
  if (error instanceof ValidationError) {
    return `${MCPErrorCode.VALIDATION_ERROR}: ${error.message}`;
  }
  if (error instanceof ResourceNotFoundError) {
    return `${MCPErrorCode.RESOURCE_NOT_FOUND}: ${error.message}`;
  }
  if (error instanceof RateLimitError) {
    return `${MCPErrorCode.RATE_LIMITED}: ${error.message}`;
  }
  if (error instanceof UnauthorizedError) {
    return `${MCPErrorCode.UNAUTHORIZED}: ${error.message}`;
  }
  if (error instanceof GitHubApiError) {
    return `${MCPErrorCode.INTERNAL_ERROR}: GitHub API Error - ${error.message}`;
  }
  return `${MCPErrorCode.INTERNAL_ERROR}: ${error instanceof Error ? error.message : String(error)}`;
}

/** The root cause behind a `ToolFailure` wrapper chain. */
export function rootCause(error: unknown): unknown {
  let current = error;
  while (current instanceof ToolFailure && current.cause !== undefined) current = current.cause;
  return current;
}

export function mapErrorToMCPError(error: unknown): Error {
  return new ToolFailure(legacyMessage(error), error);
}
