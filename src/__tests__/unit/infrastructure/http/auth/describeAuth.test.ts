import { describe, expect, it } from "vitest";
import { describeAuth } from "../../../../../infrastructure/http/auth/describeAuth";

const oauth = { issuer: "https://idp.example", audience: "mcp", requiredScopes: [] };

describe("describeAuth", () => {
  it("names a shared bearer's actor as the shared-token principal", () => {
    expect(describeAuth({ sharedToken: () => "s3cret" })).toEqual({
      authMode: "token",
      actor: "shared-token",
    });
  });

  it("names OAuth actors by the JWT subject", () => {
    expect(describeAuth({ oauth })).toEqual({ authMode: "oauth", actor: "JWT sub" });
  });

  it("reports both naming schemes when OAuth and a shared token are configured", () => {
    expect(describeAuth({ oauth, sharedToken: () => "s3cret" })).toEqual({
      authMode: "oauth",
      actor: "JWT sub or shared-token",
    });
  });

  it("is none, without an actor, when nothing authenticates callers (an empty token does not count)", () => {
    expect(describeAuth({ sharedToken: () => undefined })).toEqual({ authMode: "none" });
    expect(describeAuth({ sharedToken: () => "" })).toEqual({ authMode: "none" });
  });
});
