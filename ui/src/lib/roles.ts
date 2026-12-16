/** The role views the dashboard has. The server may list more roles (e.g. worker); they get no view here. */
export const ROLE_ORDER = ["exec", "pm", "em", "orchestrator", "reviewer"] as const;
export type UiRole = (typeof ROLE_ORDER)[number];

/** Every top-level view: one per role, plus the platform view. Each is its own route kind. */
export const VIEW_ORDER = [...ROLE_ORDER, "ops"] as const;
export type ViewId = (typeof VIEW_ORDER)[number];

export const VIEWS: Record<ViewId, { label: string; summary: string }> = {
  exec: {
    label: "Executive",
    summary: "Will the release land, what it costs, and the decisions only you can make.",
  },
  pm: {
    label: "Product manager",
    summary: "What needs attention, how the sprint is going and a status update draft.",
  },
  em: {
    label: "Engineering manager",
    summary: "The agent fleet: who is stuck, who is stale, who is running out of budget.",
  },
  orchestrator: {
    label: "Orchestrator",
    summary: "Fleet capacity and the work waiting for an agent.",
  },
  reviewer: {
    label: "Reviewer",
    summary: "The review queue and the pull requests that need eyes.",
  },
  ops: {
    label: "Platform",
    summary: "Setup readiness, policy and who changed what.",
  },
};

export function isUiRole(value: string): value is UiRole {
  return (ROLE_ORDER as readonly string[]).includes(value);
}

export function isViewId(value: string): value is ViewId {
  return (VIEW_ORDER as readonly string[]).includes(value);
}

/** Roles the server offers that this UI has a view for, in display order. */
export function visibleRoles(serverRoles: readonly string[]): UiRole[] {
  return ROLE_ORDER.filter((role) => serverRoles.includes(role));
}

/** The offered role views, then the platform view (it is not a role, so the server never lists it). */
export function visibleViews(serverRoles: readonly string[]): ViewId[] {
  return [...visibleRoles(serverRoles), "ops"];
}
