import { afterEach, describe, expect, it } from "vitest";
import { getRepoAllowList } from "../../env";

describe("getRepoAllowList", () => {
  afterEach(() => {
    delete process.env.GITHUB_REPO_ALLOWLIST;
  });

  it("is empty when unset (only the configured repo is reachable)", () => {
    expect(getRepoAllowList()).toEqual([]);
  });

  it("parses comma-separated entries with whitespace", () => {
    process.env.GITHUB_REPO_ALLOWLIST = " acme/api , partner/* ,";
    expect(getRepoAllowList()).toEqual(["acme/api", "partner/*"]);
  });

  it("fails loudly naming the setting on a malformed entry", () => {
    process.env.GITHUB_REPO_ALLOWLIST = "acme";
    expect(() => getRepoAllowList()).toThrow(/GITHUB_REPO_ALLOWLIST/);
  });
});
