import type { HttpRoute } from "./types";

export function matchesPath(route: HttpRoute, pathname: string): boolean {
  const { path } = route;
  if (typeof path === "string") return pathname === path;
  if (path instanceof RegExp) {
    // A global/sticky RegExp is stateful; always test from the start.
    path.lastIndex = 0;
    return path.test(pathname);
  }
  const prefix = path.prefix;
  if (prefix.endsWith("/")) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function matchesMethod(route: HttpRoute, method: string): boolean {
  if (route.method === "*") return true;
  const methods: readonly string[] = Array.isArray(route.method) ? route.method : [route.method];
  return methods.includes(method);
}

export type RouteResolution =
  | { kind: "match"; route: HttpRoute }
  /** The path exists but not for this method. */
  | { kind: "method-not-allowed"; allow: string[]; routes: HttpRoute[] }
  | { kind: "not-found" };

/**
 * First route (in registration order) matching path and method wins. A path
 * matched only by other methods is a 405 listing them; HEAD is served by GET routes.
 */
export function resolveRoute(
  routes: readonly HttpRoute[],
  method: string,
  pathname: string
): RouteResolution {
  const pathMatches = routes.filter((route) => matchesPath(route, pathname));
  const effectiveMethod = method === "HEAD" ? "GET" : method;
  const hit = pathMatches.find(
    (route) => matchesMethod(route, method) || matchesMethod(route, effectiveMethod)
  );
  if (hit) return { kind: "match", route: hit };
  if (pathMatches.length === 0) return { kind: "not-found" };
  const allow = new Set<string>();
  for (const route of pathMatches) {
    for (const m of Array.isArray(route.method) ? route.method : [route.method]) allow.add(m);
  }
  return { kind: "method-not-allowed", allow: [...allow], routes: pathMatches };
}
