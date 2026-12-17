import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../../../ui/src/lib/api";
import { parseChallenge, tokenGuidance } from "../../../../ui/src/lib/auth";

describe("token prompt guidance", () => {
  it("tells OAuth from the shared token by the resource_metadata the server advertises", () => {
    expect(
      parseChallenge('Bearer realm="mcp", resource_metadata="https://h/.well-known/x"')
    ).toEqual({ mode: "oauth", resourceMetadata: "https://h/.well-known/x" });
    expect(parseChallenge('Bearer realm="mcp"')).toEqual({ mode: "token" });
    expect(parseChallenge(null)).toEqual({ mode: "token" });
  });

  it("differs per mode: issuer, expiry and write scope under OAuth; EVENTS_AUTH_TOKEN for the shared token", () => {
    const oauth = tokenGuidance(
      { mode: "oauth", resourceMetadata: "u" },
      { issuer: "https://issuer.example", scopesSupported: ["mcp:access", "ops:write"] }
    );
    expect(oauth.source).toContain("https://issuer.example");
    expect(oauth.source).toContain("expires");
    expect(oauth.writes).toContain("ops:write");
    expect(oauth.writes).not.toContain("dashboard:write");
    const unknown = tokenGuidance({ mode: "oauth", resourceMetadata: "u" });
    expect(unknown.writes).toContain("default dashboard:write");
    const shared = tokenGuidance({ mode: "token" });
    expect(shared.source).toContain("EVENTS_AUTH_TOKEN");
    expect(shared.writes).not.toContain("dashboard:write");
  });

  it("hands the 401 challenge to the prompt", async () => {
    const onUnauthorized = vi.fn();
    const api = createApiClient({
      getToken: () => undefined,
      onUnauthorized,
      fetch: (async () =>
        new Response("{}", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="u"' },
        })) as never,
    });
    await expect(api.get("/x")).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledWith('Bearer resource_metadata="u"');
  });
});
