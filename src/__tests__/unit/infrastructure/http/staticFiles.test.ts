import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import nock from "nock";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventStore } from "../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import { RejectAllAuthenticator } from "../../../../infrastructure/http/auth/createInboundAuthenticator";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import { staticRoute } from "../../../../infrastructure/http/static-files";
import type { ILogger } from "../../../../infrastructure/logger/index";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Raw request so the path reaches the server exactly as written (fetch normalizes it). */
function request(
  base: string,
  rawPath: string,
  headers: Record<string, string> = {},
  method = "GET"
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const req = http.request(
      { hostname, port, path: rawPath, method, headers, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("static file serving (dashboard helper)", () => {
  let dir: string;
  let outside: string;
  let server: HttpServer;
  let base: string;
  const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });

  beforeEach(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "static-files-"));
    dir = path.join(tmp, "dist");
    outside = path.join(tmp, "secret.txt");
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.writeFileSync(outside, "TOP-SECRET");
    fs.writeFileSync(path.join(dir, "index.html"), "<html>app</html>");
    fs.writeFileSync(path.join(dir, "assets", "app-3fa9c1d2.js"), "console.log(1)");
    fs.writeFileSync(path.join(dir, ".env"), "TOKEN=1");
    fs.symlinkSync(outside, path.join(dir, "leak.txt"));

    server = new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      { on: vi.fn(), getStats: vi.fn(() => ({})) } as unknown as EventSubscriptionManager,
      { getStats: vi.fn(async () => ({})) } as unknown as EventStore,
      {
        port: 0,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        extraRoutes: [
          staticRoute({
            root: dir,
            mountPath: "/ui",
            spaFallback: true,
            immutable: /^\/assets\/.+-[0-9a-f]{8}\./,
          }),
        ],
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      new RejectAllAuthenticator()
    );
    await server.start();
    base = `http://127.0.0.1:${server.getStatus().port}`;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it("serves a file with its content type, ETag and a long immutable cache for hashed assets", async () => {
    const res = await request(base, "/ui/assets/app-3fa9c1d2.js");
    expect(res.status).toBe(200);
    expect(res.body).toBe("console.log(1)");
    expect(res.headers["content-type"]).toContain("text/javascript");
    expect(res.headers.etag).toBeTruthy();
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("hardens the UI shell and its assets with a CSP, nosniff, no-referrer and no framing", async () => {
    for (const res of [
      await request(base, "/ui/", { accept: "text/html" }),
      await request(base, "/ui/assets/app-3fa9c1d2.js"),
    ]) {
      expect(res.status).toBe(200);
      const csp = String(res.headers["content-security-policy"]);
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["x-frame-options"]).toBe("DENY");
    }
  });

  it("marks non-UI responses nosniff, no-referrer and no-store, without a CSP", async () => {
    const res = await request(base, "/api/v1/anything", { accept: "application/json" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toBeUndefined();
  });

  it("answers 304 when the ETag still matches, and always revalidates index.html", async () => {
    const first = await request(base, "/ui/", { accept: "text/html" });
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-cache");
    const again = await request(base, "/ui/", {
      accept: "text/html",
      "if-none-match": String(first.headers.etag),
    });
    expect(again.status).toBe(304);
    expect(again.body).toBe("");
  });

  it("refuses an encoded ../ traversal and never returns the outside file", async () => {
    const res = await request(base, "/ui/%2e%2e%2fsecret.txt");
    expect(res.status).toBe(403);
    expect(res.body).not.toContain("TOP-SECRET");
    const nested = await request(base, "/ui/assets/..%2f..%2fsecret.txt");
    expect(nested.status).toBe(403);
    expect(nested.body).not.toContain("TOP-SECRET");
  });

  it("refuses a symlink that escapes the root and never serves dotfiles", async () => {
    const leak = await request(base, "/ui/leak.txt");
    expect(leak.status).toBe(403);
    expect(leak.body).not.toContain("TOP-SECRET");
    expect((await request(base, "/ui/.env")).status).toBe(404);
  });

  it("serves index.html as SPA fallback only for GET requests that accept text/html", async () => {
    const page = await request(base, "/ui/projects/42", { accept: "text/html,*/*" });
    expect(page.status).toBe(200);
    expect(page.body).toBe("<html>app</html>");

    // An asset-style or API-style request for a missing path is a real 404, not the shell.
    expect((await request(base, "/ui/missing.js", { accept: "*/*" })).status).toBe(404);
    expect((await request(base, "/ui/projects/42", { accept: "application/json" })).status).toBe(
      404
    );
    // HEAD is not GET: no fallback body is promised for unknown paths.
    expect((await request(base, "/ui/projects/42", { accept: "text/html" }, "HEAD")).status).toBe(
      404
    );
  });

  it("does not accept writes on the mount", async () => {
    const res = await request(base, "/ui/index.html", {}, "POST");
    expect(res.status).toBe(405);
  });
});
