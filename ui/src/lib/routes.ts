import { isViewId, VIEWS, type ViewId } from "./roles";

/**
 * Where the address bar points. A role view is its own kind (`exec`, `pm`, ...), so a page is
 * picked by `route.kind` alone; detail routes carry the id they show.
 */
export type Route =
  | { kind: ViewId }
  | { kind: "agent"; id: string }
  | { kind: "task"; number: number }
  | { kind: "milestone"; number: number }
  | { kind: "insight"; id: string };

export type DetailRoute = Exclude<Route, { kind: ViewId }>;

export function isViewRoute(route: Route): route is { kind: ViewId } {
  return isViewId(route.kind);
}

const POSITIVE_INTEGER = /^[1-9]\d*$/;

function decode(segment: string): string | undefined {
  try {
    const value = decodeURIComponent(segment);
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/**
 * `#/pm` -> pm, `#/tasks/42` -> task 42, `#/agents/a-1` -> agent. Undefined when the hash names
 * nothing the UI has (including a task or milestone id that is not a positive integer).
 * Trailing segments after a view are ignored, as is a `?query`.
 */
export function parseRoute(hash: string): Route | undefined {
  const path = hash.replace(/^#\/?/, "").split("?")[0] ?? "";
  const [head = "", second] = path.split("/");
  if (isViewId(head)) return { kind: head };
  if (second === undefined) return undefined;
  switch (head) {
    case "tasks":
      return POSITIVE_INTEGER.test(second) ? { kind: "task", number: Number(second) } : undefined;
    case "milestones":
      return POSITIVE_INTEGER.test(second)
        ? { kind: "milestone", number: Number(second) }
        : undefined;
    case "agents": {
      const id = decode(second);
      return id === undefined ? undefined : { kind: "agent", id };
    }
    case "insights": {
      const id = decode(second);
      return id === undefined ? undefined : { kind: "insight", id };
    }
    default:
      return undefined;
  }
}

export function hrefFor(route: Route): string {
  switch (route.kind) {
    case "agent":
      return `#/agents/${encodeURIComponent(route.id)}`;
    case "insight":
      return `#/insights/${encodeURIComponent(route.id)}`;
    case "task":
      return `#/tasks/${route.number}`;
    case "milestone":
      return `#/milestones/${route.number}`;
    default:
      return `#/${route.kind}`;
  }
}

export const hrefForView = (view: ViewId): string => hrefFor({ kind: view });
export const agentHref = (id: string): string => hrefFor({ kind: "agent", id });
export const taskHref = (number: number): string => hrefFor({ kind: "task", number });
export const milestoneHref = (number: number): string => hrefFor({ kind: "milestone", number });
export const insightHref = (id: string): string => hrefFor({ kind: "insight", id });

export function sameRoute(a: Route, b: Route): boolean {
  return hrefFor(a) === hrefFor(b);
}

/**
 * The route to show: the parsed one, except that a view the server does not offer (or an
 * unparseable hash) falls back to the first offered view. Detail routes are always shown.
 */
export function resolveRoute(hash: string, offered: readonly ViewId[]): Route | undefined {
  const parsed = parseRoute(hash);
  if (parsed !== undefined && (!isViewRoute(parsed) || offered.includes(parsed.kind))) {
    return parsed;
  }
  const first = offered[0];
  return first === undefined ? undefined : { kind: first };
}

/**
 * The hash to rewrite the address bar to when the current one does not name what is shown
 * (`#/bogus`, `#`, a view this server does not offer, `#/tasks/abc`); undefined when it is honest.
 */
export function correctedHash(hash: string, offered: readonly ViewId[]): string | undefined {
  const shown = resolveRoute(hash, offered);
  if (shown === undefined) return undefined;
  const parsed = parseRoute(hash);
  return parsed !== undefined && sameRoute(parsed, shown) ? undefined : hrefFor(shown);
}

/** Document title and heading for a route. */
export function routeTitle(route: Route): string {
  switch (route.kind) {
    case "agent":
      return `Agent ${route.id}`;
    case "task":
      return `Task #${route.number}`;
    case "milestone":
      return `Milestone #${route.number}`;
    case "insight":
      return `Insight ${route.id}`;
    default:
      return VIEWS[route.kind].label;
  }
}
