import { describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { readRegistryHead } from "../../../../infrastructure/agent/RegistryHeadRead";
import type { GitHubRepositoryFactory } from "../../../../infrastructure/github/GitHubRepositoryFactory";
import { fileNotInCommit } from "../../../helpers/FakeGitHub";

const HEAD = "c0ffee";

/** A factory whose GraphQL answers the head read with `target`, as GitHub would (`null`: no such branch). */
function answering(target: unknown): GitHubRepositoryFactory {
  const graphql = vi.fn(async () => ({
    repository: { ref: target === null ? null : { target } },
  }));
  return { graphql } as unknown as GitHubRepositoryFactory;
}

/** A factory whose GraphQL request fails with `error`, as the executor reports it. */
function failing(error: Error): GitHubRepositoryFactory {
  return {
    graphql: vi.fn(async () => Promise.reject(error)),
  } as unknown as GitHubRepositoryFactory;
}

/** A blob entry of `Commit.file`, whole unless told otherwise. */
function blob(oid: string, text: string, over: { byteSize?: number; isTruncated?: boolean } = {}) {
  return {
    oid,
    object: {
      byteSize: over.byteSize ?? Buffer.byteLength(text, "utf8"),
      isTruncated: over.isTruncated ?? false,
      text,
    },
  };
}

describe("readRegistryHead", () => {
  it("names the head and holds each file it returned whole, with the blob sha a write presents", async () => {
    const factory = answering({
      oid: HEAD,
      a: blob("sha-claims", '{"claims":{}}'),
      b: blob("sha-registry", "[]"),
    });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head?.commitSha).toBe(HEAD);
    expect(head?.file("claims.json")).toEqual({ sha: "sha-claims", text: '{"claims":{}}' });
    expect(head?.file("registry.json")).toEqual({ sha: "sha-registry", text: "[]" });
    expect(head?.file("unpaid-debits.json")).toBeUndefined();
  });

  it("does not hold a file GitHub cut off: the cut text is not null, but it is not the file", async () => {
    const whole = `{"agents":["${"x".repeat(1_000)}"]}`;
    const cut = whole.slice(0, 500);
    const factory = answering({
      oid: HEAD,
      a: blob("sha-claims", cut, { byteSize: Buffer.byteLength(whole), isTruncated: true }),
      b: blob("sha-registry", "[]"),
    });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head?.file("claims.json")).toBeUndefined();
    expect(head?.file("registry.json")?.text).toBe("[]");
  });

  it("does not hold a file flagged truncated, whatever its sizes say", async () => {
    const factory = answering({
      oid: HEAD,
      a: blob("sha-claims", "{}", { isTruncated: true }),
      b: blob("sha-registry", "[]"),
    });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head?.file("claims.json")).toBeUndefined();
  });

  it("does not hold text that is not the whole blob even when no truncation is flagged", async () => {
    const factory = answering({
      oid: HEAD,
      a: blob("sha-claims", "{}", { byteSize: 4_096 }),
      b: blob("sha-registry", "[]"),
    });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head?.file("claims.json")).toBeUndefined();
  });

  it("holds a file whose text is longer in bytes than in characters: byteSize counts bytes", async () => {
    const text = JSON.stringify([{ id: "a", name: "Zoë 🤖" }]);
    const factory = answering({
      oid: HEAD,
      a: blob("sha-claims", "{}"),
      b: blob("sha-registry", text),
    });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(text.length);
    expect(head?.file("registry.json")).toEqual({ sha: "sha-registry", text });
  });

  it("does not hold a file the response has as null, which the schema allows", async () => {
    const factory = answering({ oid: HEAD, a: null, b: blob("sha-registry", "[]") });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head?.commitSha).toBe(HEAD);
    expect(head?.file("claims.json")).toBeUndefined();
    expect(head?.file("registry.json")?.text).toBe("[]");
  });

  it("does not hold a path that is a directory: its object carries no blob fields", async () => {
    const factory = answering({
      oid: HEAD,
      a: blob("sha-claims", "{}"),
      b: { oid: "sha-tree", object: {} },
    });

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head?.commitSha).toBe(HEAD);
    expect(head?.file("claims.json")?.text).toBe("{}");
    expect(head?.file("registry.json")).toBeUndefined();
  });

  it("is undefined when the branch does not exist, so the caller can create it", async () => {
    const head = await readRegistryHead(answering(null), "claims.json", "registry.json");

    expect(head).toBeUndefined();
  });

  it("is undefined when GitHub fails the request because a file is not in the commit, so the caller reads the ref and the files itself", async () => {
    const factory = failing(fileNotInCommit("claims.json", "a"));

    const head = await readRegistryHead(factory, "claims.json", "registry.json");

    expect(head).toBeUndefined();
  });

  it("throws every other failure: a refused token is not a file that is absent", async () => {
    const refused = new GitHubApiError(
      "Permission denied while executing GraphQL operation: Resource not accessible",
      undefined,
      "FORBIDDEN",
      MCPErrorCode.UNAUTHORIZED
    );

    await expect(readRegistryHead(failing(refused), "claims.json", "registry.json")).rejects.toBe(
      refused
    );
    await expect(
      readRegistryHead(failing(new Error("socket hang up")), "claims.json", "registry.json")
    ).rejects.toThrow("socket hang up");
  });
});
