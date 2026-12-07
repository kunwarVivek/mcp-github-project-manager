import { describe, expect, it } from "vitest";
import {
  actionDenialReason,
  DEFAULT_STALE_POLICY,
  defaultOpsPolicyDocument,
  isActionAllowed,
  OpsPolicyDocumentSchema,
  staleMinutesFor,
} from "../../../domain/policy";
import {
  formatRepoRef,
  isRepoAllowed,
  parseRepoRef,
  RepoAllowListSchema,
  sameRepo,
} from "../../../domain/repo-ref";

describe("RepoRef", () => {
  it("parses and formats round-trip; rejects malformed input", () => {
    const ref = parseRepoRef("Acme/web.app");
    expect(ref).toEqual({ owner: "Acme", repo: "web.app" });
    expect(formatRepoRef(ref as NonNullable<typeof ref>)).toBe("Acme/web.app");
    for (const bad of ["acme", "a/b/c", "/repo", "acme/", "acme/..", "-x/y", "a b/c"]) {
      expect(parseRepoRef(bad)).toBeUndefined();
    }
  });

  it("compares case-insensitively", () => {
    expect(sameRepo({ owner: "Acme", repo: "Web" }, { owner: "acme", repo: "web" })).toBe(true);
  });
});

describe("RepoAllowList", () => {
  const ref = { owner: "acme", repo: "web" };

  it("matches exact entries and owner wildcards, case-insensitively", () => {
    expect(isRepoAllowed(["acme/web"], ref)).toBe(true);
    expect(isRepoAllowed(["ACME/*"], ref)).toBe(true);
    expect(isRepoAllowed(["acme/api"], ref)).toBe(false);
    expect(isRepoAllowed(["acmecorp/*"], ref)).toBe(false);
  });

  it("an empty list allows nothing", () => {
    expect(isRepoAllowed([], ref)).toBe(false);
  });

  it("rejects entries that are neither owner/repo nor owner/*", () => {
    expect(RepoAllowListSchema.safeParse(["acme/*", "acme/web"]).success).toBe(true);
    expect(RepoAllowListSchema.safeParse(["*/*"]).success).toBe(false);
    expect(RepoAllowListSchema.safeParse(["acme"]).success).toBe(false);
  });
});

describe("ActionPolicy", () => {
  it("readOnly blocks write and destructive but not read", () => {
    const policy = { readOnly: true, deny: [] };
    expect(isActionAllowed(policy, "manage_issues", "list", "read")).toBe(true);
    expect(isActionAllowed(policy, "manage_issues", "create", "write")).toBe(false);
    expect(isActionAllowed(policy, "manage_branches", "delete_protection", "destructive")).toBe(
      false
    );
  });

  it("deny matches tool.action and tool.* only", () => {
    const policy = { readOnly: false, deny: ["manage_releases.delete", "agent_manage.*"] };
    expect(isActionAllowed(policy, "manage_releases", "delete", "destructive")).toBe(false);
    expect(isActionAllowed(policy, "manage_releases", "create", "write")).toBe(true);
    expect(isActionAllowed(policy, "agent_manage", "reclaim_stale", "write")).toBe(false);
    expect(isActionAllowed(policy, "agent_manage_x", "a", "write")).toBe(true);
    expect(actionDenialReason(policy, "agent_manage", "x", "read")).toContain("agent_manage.*");
  });
});

describe("stale policy and ops document", () => {
  it("per-role override beats the 30 minute default", () => {
    const policy = { defaultMinutes: 30, perRole: { reviewer: 240 } };
    expect(staleMinutesFor(policy, "reviewer")).toBe(240);
    expect(staleMinutesFor(policy, "engineer")).toBe(30);
    expect(staleMinutesFor(policy, undefined)).toBe(30);
    expect(DEFAULT_STALE_POLICY.defaultMinutes).toBe(30);
  });

  it("the default document validates and survives JSON round-trip", () => {
    const doc = defaultOpsPolicyDocument(new Date("2026-12-07T00:00:00Z"));
    const parsed = OpsPolicyDocumentSchema.parse(JSON.parse(JSON.stringify(doc)));
    expect(parsed).toEqual(doc);
  });
});
