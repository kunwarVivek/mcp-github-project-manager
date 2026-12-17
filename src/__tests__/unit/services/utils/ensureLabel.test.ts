import { describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { mapErrorToMCPError } from "../../../../services/utils/ErrorMapper";
import { ensureLabel } from "../../../../services/utils/ensureLabel";

const alreadyExists = () =>
  mapErrorToMCPError(
    new GitHubApiError(
      "Already exists: GitHub reports Label name already exists - name: already_exists",
      422,
      "ALREADY_EXISTS",
      MCPErrorCode.ALREADY_EXISTS
    )
  );

function fakeLabels(names: string[]) {
  return {
    listLabels: vi.fn(async () =>
      names.map((name, id) => ({ id, name, color: "", description: "" }))
    ),
    createLabel: vi.fn(async (d: { name: string }) => ({
      id: 99,
      name: d.name,
      color: "ededed",
      description: "",
    })),
  };
}

describe("ensureLabel", () => {
  it("finds the label in the repository listing regardless of case, and creates nothing", async () => {
    const labels = fakeLabels(["Triaged"]);

    await expect(ensureLabel(labels, { name: "triaged" })).resolves.toEqual({ created: false });
    expect(labels.createLabel).not.toHaveBeenCalled();
  });

  it("uses the names the caller already read instead of listing again", async () => {
    const labels = fakeLabels([]);

    await expect(ensureLabel(labels, { name: "bug" }, ["BUG"])).resolves.toEqual({
      created: false,
    });
    expect(labels.listLabels).not.toHaveBeenCalled();
  });

  it("creates a missing label", async () => {
    const labels = fakeLabels(["bug"]);

    await expect(ensureLabel(labels, { name: "prd", color: "abcdef" })).resolves.toEqual({
      created: true,
    });
    expect(labels.createLabel).toHaveBeenCalledWith({ name: "prd", color: "abcdef" });
  });

  it("treats GitHub's 'already exists' on create as present (a label past the listing page, or a racing writer)", async () => {
    const labels = fakeLabels([]);
    labels.createLabel.mockRejectedValue(alreadyExists());

    await expect(ensureLabel(labels, { name: "triaged" }, [])).resolves.toEqual({
      created: false,
    });
  });

  it("still throws any other failure", async () => {
    const labels = fakeLabels([]);
    labels.createLabel.mockRejectedValue(
      mapErrorToMCPError(new GitHubApiError("Forbidden", 403, "FORBIDDEN"))
    );

    await expect(ensureLabel(labels, { name: "triaged" }, [])).rejects.toThrow(/Forbidden/);
  });
});
