import { describe, expect, it } from "vitest";
import { GitHubApiError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { GitHubErrorHandler } from "../../../../infrastructure/github/GitHubErrorHandler";
import { ToolValidator } from "../../../../infrastructure/tools/ToolValidator";

/** Mimics Octokit's GraphqlResponseError: no HTTP status, an `errors` array. */
class FakeGraphqlResponseError extends Error {
  readonly response: unknown = { data: null };
  constructor(readonly errors: Array<Record<string, unknown>>) {
    super(
      `Request failed due to following response errors:\n${errors.map((e) => ` - ${e.message}`).join("\n")}`
    );
  }
}

const fields = [
  "id",
  "number",
  "title",
  "shortDescription",
  "public",
  "closed",
  "createdAt",
  "updatedAt",
  "url",
  "readme",
  "owner",
  "items",
];

function scopeErrors() {
  return fields.map((f) => ({
    type: "INSUFFICIENT_SCOPES",
    path: ["viewer", "projectsV2", "nodes", f],
    message: `Your token has not been granted the required scopes to execute this query. The '${f}' field requires one of the following scopes: ['read:project', 'project'], but your token has only been granted the: ['repo'] scopes. Please modify your token's scopes at: https://github.com/settings/tokens.`,
  }));
}

describe("GitHubErrorHandler GraphQL errors", () => {
  const handler = new GitHubErrorHandler();

  it("collapses repeated INSUFFICIENT_SCOPES errors into one short permission message", () => {
    const result = handler.handleError(
      new FakeGraphqlResponseError(scopeErrors()),
      "listing projects"
    );
    expect(result).toBeInstanceOf(GitHubApiError);
    const err = result as GitHubApiError;
    expect(err.message).not.toContain("undefined");
    expect(err.message.length).toBeLessThan(400);
    expect(err.message.match(/read:project/g)).toHaveLength(1);
    expect(err.mcpErrorCode).toBe(MCPErrorCode.UNAUTHORIZED);
    expect(err.details?.totalErrors).toBe(12);
  });

  it("reaches the tool response with the permission code and the short message", () => {
    const err = handler.handleError(new FakeGraphqlResponseError(scopeErrors()));
    const mapped = ToolValidator.classifyError(err, "manage_project");
    expect(mapped.code).toBe(MCPErrorCode.GITHUB_UNAUTHORIZED);
    expect(mapped.message).not.toContain("undefined");
    expect(mapped.message.length).toBeLessThan(400);
  });

  it("classifies a GraphQL NOT_FOUND error", () => {
    const err = handler.handleError(
      new FakeGraphqlResponseError([
        { type: "NOT_FOUND", message: "Could not resolve to a Repository" },
      ])
    ) as GitHubApiError;
    expect(err.mcpErrorCode).toBe(MCPErrorCode.RESOURCE_NOT_FOUND);
    expect(err.message).not.toContain("undefined");
  });

  it("classifies a GraphQL UNPROCESSABLE error as the REST 422 validation failure", () => {
    const err = handler.handleError(
      new FakeGraphqlResponseError([
        {
          type: "UNPROCESSABLE",
          path: ["markProjectV2AsTemplate"],
          message: "Only projects owned by an Organization can be marked as a template.",
        },
      ]),
      "executing GraphQL query"
    ) as GitHubApiError;
    expect(err.status).toBe(422);
    expect(err.code).toBe("VALIDATION_FAILED");
    expect(err.mcpErrorCode).toBe(MCPErrorCode.VALIDATION_ERROR);
    expect(err.message).toContain("Only projects owned by an Organization");
  });

  it("classifies a GraphQL VALIDATION error (a mutation's own validation) as the 422 validation failure", () => {
    const err = handler.handleError(
      new FakeGraphqlResponseError([
        {
          type: "VALIDATION",
          path: ["addBlockedBy"],
          message:
            "Validation failed: this dependency would create a cycle where the target is already blocked by the source",
        },
      ]),
      "executing GraphQL query"
    ) as GitHubApiError;
    expect(err.status).toBe(422);
    expect(err.code).toBe("VALIDATION_FAILED");
    expect(err.mcpErrorCode).toBe(MCPErrorCode.VALIDATION_ERROR);
    expect(err.message).toContain("would create a cycle");
  });

  it("names the code and path of a status-less schema validation error", () => {
    const err = handler.handleError(
      new FakeGraphqlResponseError([
        {
          message: "Field 'projectV2Item' doesn't exist on type 'AddProjectV2DraftIssuePayload'",
          path: ["mutation", "addProjectV2DraftIssue", "projectV2Item"],
          extensions: { code: "undefinedField", typeName: "AddProjectV2DraftIssuePayload" },
        },
      ]),
      "executing GraphQL query"
    ) as GitHubApiError;
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err.message).not.toContain("undefined)");
    expect(err.message).not.toContain("(undefined");
    expect(err.message).toContain("undefinedField");
    expect(err.message).toContain("mutation.addProjectV2DraftIssue.projectV2Item");
    expect(err.message).toContain("doesn't exist on type");
  });

  it("pre-send network failures say the request never reached GitHub and to retry", () => {
    const err = handler.handleError(
      Object.assign(new Error("dns"), { code: "ENOTFOUND" }),
      "creating issue"
    );
    expect(err).toMatchObject({ code: "GITHUB_UNREACHABLE" });
    expect(err.message).toMatch(/never reached GitHub/);
  });

  it.each(["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "SOCKET_TIMEOUT"])(
    "%s on a write is an unknown outcome: check before retrying, never 'never reached'",
    (code) => {
      const err = handler.handleError(Object.assign(new Error("x"), { code }), "creating issue");
      expect(err).toMatchObject({ code: "GITHUB_OUTCOME_UNKNOWN" });
      expect(err.message).not.toMatch(/never reached/);
      expect(err.message).toMatch(/outcome is unknown/);
      expect(err.message).toMatch(/before retrying/);
    }
  );

  it("a connection drop on a read is safe to retry", () => {
    const err = handler.handleError(
      Object.assign(new Error("x"), { code: "ECONNRESET" }),
      "listing issues",
      true
    );
    expect(err).toMatchObject({ code: "GITHUB_UNREACHABLE" });
    expect(err.message).not.toMatch(/never reached/);
  });

  it("keeps REST messages unchanged", () => {
    const rest = Object.assign(new Error("Not Found"), { status: 404 });
    expect(handler.handleError(rest).message).toBe("Resource not found: Not Found");
    const server = Object.assign(new Error("boom"), { status: 500 });
    expect(handler.handleError(server, undefined, true).message).toBe(
      "GitHub API error (500): boom"
    );
  });

  it("a refused HTTP/2 stream on a write is replayable, not an unknown outcome", () => {
    const err = handler.handleError(
      Object.assign(new Error("Stream closed with error code NGHTTP2_REFUSED_STREAM"), {
        status: 503,
      }),
      "creating issue"
    );
    expect(err).not.toMatchObject({ code: "GITHUB_OUTCOME_UNKNOWN" });
  });
});
