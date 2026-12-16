import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { staticRoute } from "../static-files";
import type { HttpRoute, HttpRouteDeps } from "./types";

export const DASHBOARD_UI_MOUNT = "/ui";

/**
 * Where the built SPA lives. In the compiled server this file is
 * `build/infrastructure/http/routes/dashboard-ui.js`, so `build/ui` is three
 * levels up; under `tsx` (no build/ beside src/) the working directory's
 * `build/ui` is used.
 */
export function findUiRoot(): string | undefined {
  const candidates = [
    fileURLToPath(new URL("../../../ui", import.meta.url)),
    path.resolve(process.cwd(), "build", "ui"),
  ];
  return candidates.find((dir) => existsSync(path.join(dir, "index.html")));
}

/**
 * The read-only dashboard SPA at `/ui` (static files, public: the page carries no
 * data; every `/api/v1` and `/agui` call it makes is authenticated). Mounted only
 * when the dashboard API is on, since the page is useless without it. When the
 * server runs without a built UI, `/ui` answers 503 saying how to build it
 * instead of a bare 404.
 */
export function dashboardUiRoutes(deps: HttpRouteDeps): HttpRoute[] {
  if (!deps.dashboardApi) return [];
  const root = findUiRoot();
  if (root === undefined) {
    deps.logger.warn(
      "DASHBOARD_ENABLED is on but the dashboard UI is not built (build/ui/index.html is missing); /ui will answer 503"
    );
    return [
      {
        method: ["GET", "HEAD"],
        path: { prefix: DASHBOARD_UI_MOUNT },
        auth: "public",
        async handle(_req, _res, ctx) {
          ctx.error(
            503,
            "The dashboard UI is not built. Run `pnpm run build` (or `pnpm run build:ui`)."
          );
        },
      },
    ];
  }
  return [
    staticRoute({
      root,
      mountPath: DASHBOARD_UI_MOUNT,
      spaFallback: true,
      immutable: /^\/assets\//,
    }),
  ];
}
