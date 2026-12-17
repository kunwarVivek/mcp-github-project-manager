import { describe, expect, it } from "vitest";
import {
  isContentsWriteConflict,
  isRefUpdateConflict,
} from "../../../../infrastructure/agent/WriteConflict";

const answer = (status: number, message: string) => Object.assign(new Error(message), { status });

describe("isRefUpdateConflict (git ref update, no force)", () => {
  it.each([
    [409, "Conflict"],
    [422, "Update is not a fast forward"],
    [422, "Update is not a fast-forward"],
    [422, "Reference cannot be updated"],
  ])("%i %s is a lost compare-and-swap", (status, message) => {
    expect(isRefUpdateConflict(answer(status, message))).toBe(true);
  });

  it.each([
    [422, "Object does not exist"],
    [422, "Validation Failed"],
    [403, "Resource not accessible by integration"],
    [500, "Server Error"],
    [409, "Repository rule violations found"],
    [422, "Reference cannot be updated: protected branch hook declined"],
    [422, "Required status check is expected (GH006)"],
  ])("%i %s is not retried", (status, message) => {
    expect(isRefUpdateConflict(answer(status, message))).toBe(false);
  });

  it("an error without a status is not a conflict", () => {
    expect(isRefUpdateConflict(new Error("Reference cannot be updated"))).toBe(false);
    expect(isRefUpdateConflict("boom")).toBe(false);
  });
});

describe("isContentsWriteConflict (Contents API PUT)", () => {
  it("409 with a stale sha is a lost race", () => {
    expect(
      isContentsWriteConflict(answer(409, "registry.json does not match abc"), {
        presentedSha: true,
      })
    ).toBe(true);
  });

  it("the Contents API can lose to the ref race too", () => {
    expect(
      isContentsWriteConflict(answer(422, "Reference cannot be updated"), { presentedSha: true })
    ).toBe(true);
  });

  it("creating a file a rival created first (sha wasn't supplied) is a lost race", () => {
    const error = answer(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
    expect(isContentsWriteConflict(error, { presentedSha: false })).toBe(true);
  });

  it("a missing sha on an update is a malformed request, not a race", () => {
    const error = answer(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
    expect(isContentsWriteConflict(error, { presentedSha: true })).toBe(false);
  });

  it.each([
    [409, "Repository rule violations found"],
    [409, "Changes must be made through a pull request. protected branch"],
    [422, "Reference cannot be updated by a ruleset"],
    [403, "Resource not accessible"],
    [404, "Not Found"],
  ])("%i %s is never retried", (status, message) => {
    expect(isContentsWriteConflict(answer(status, message), { presentedSha: false })).toBe(false);
  });
});
