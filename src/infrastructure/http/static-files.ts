import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import type { HttpRoute } from "./routes/types";

export interface StaticFilesOptions {
  /** Directory to serve. Files whose real path leaves it (symlinks) are never served. */
  root: string;
  /** URL prefix the directory is mounted on, e.g. `/ui`. No trailing slash. */
  mountPath: string;
  /** Serve `index.html` for unknown paths of GET requests that accept `text/html` (client-side routing). */
  spaFallback?: boolean;
  /** Paths (relative to the mount, e.g. `/assets/app-3fa9c1d2.js`) matching this get a 1-year immutable cache. */
  immutable?: RegExp;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const NOT_FOUND = Symbol("not-found");

/**
 * Resolves a mount-relative URL path to a file inside `realRoot`.
 * Returns the file path, `"forbidden"` for traversal attempts, or NOT_FOUND.
 */
async function resolveFile(
  realRoot: string,
  relative: string
): Promise<string | "forbidden" | typeof NOT_FOUND> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return "forbidden";
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return "forbidden";
  const segments = decoded.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === ".." || s === ".")) return "forbidden";
  // Dotfiles (.env, .git, ...) are never served.
  if (segments.some((s) => s.startsWith("."))) return NOT_FOUND;

  const candidate = path.join(realRoot, ...segments);
  try {
    let file = await realpath(candidate);
    if (file !== realRoot && !file.startsWith(realRoot + path.sep)) return "forbidden";
    if ((await stat(file)).isDirectory()) file = path.join(file, "index.html");
    const real = await realpath(file);
    if (!real.startsWith(realRoot + path.sep)) return "forbidden";
    return (await stat(real)).isFile() ? real : NOT_FOUND;
  } catch {
    return NOT_FOUND;
  }
}

/**
 * Handler for a static-asset route (`{ prefix: mountPath }`, GET/HEAD):
 * ETag + If-None-Match (304), Cache-Control (index.html always revalidates),
 * traversal-safe, optional SPA fallback. Unused until a feature mounts it:
 *
 *   staticRoute({ root: dashboardDir, mountPath: "/ui", spaFallback: true })
 */
export function createStaticHandler(options: StaticFilesOptions): HttpRoute["handle"] {
  let realRootPromise: Promise<string> | undefined;
  const realRoot = (): Promise<string> => {
    realRootPromise ??= realpath(path.resolve(options.root));
    return realRootPromise;
  };

  return async (req, res, ctx) => {
    const root = await realRoot().catch(() => undefined);
    if (!root) {
      ctx.error(404, "Not found");
      return;
    }
    const relative = ctx.pathname.slice(options.mountPath.length) || "/";
    let file = await resolveFile(root, relative);
    if (file === "forbidden") {
      ctx.error(403, "Forbidden");
      return;
    }
    if (file === NOT_FOUND) {
      const wantsHtml = (req.headers.accept ?? "").includes("text/html");
      if (options.spaFallback && req.method === "GET" && wantsHtml) {
        file = await resolveFile(root, "/index.html");
      }
      if (file === "forbidden" || file === NOT_FOUND) {
        ctx.error(404, "Not found");
        return;
      }
    }

    const info = await stat(file);
    const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const ext = path.extname(file).toLowerCase();
    const isHtml = ext === ".html";
    const relPath = `/${path.relative(root, file).split(path.sep).join("/")}`;
    const cacheControl = isHtml
      ? "no-cache"
      : options.immutable?.test(relPath)
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600";
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", cacheControl);

    const ifNoneMatch = req.headers["if-none-match"];
    if (ifNoneMatch?.split(",").some((t) => t.trim() === etag || t.trim() === "*")) {
      res.writeHead(304);
      res.end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": info.size,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    await pipeline(createReadStream(file), res);
  };
}

export function staticRoute(options: StaticFilesOptions): HttpRoute {
  return {
    method: ["GET", "HEAD"],
    path: { prefix: options.mountPath },
    auth: "public",
    handle: createStaticHandler(options),
  };
}
