/** The views the dashboard has. The server may list more roles (e.g. worker); they get no view here. */
export const ROLE_ORDER = ["exec", "pm", "em", "orchestrator", "reviewer"] as const;
export type UiRole = (typeof ROLE_ORDER)[number];
export type ViewKind = "exec" | "pm" | "fleet" | "review";

export const ROLE_VIEWS: Record<UiRole, { label: string; kind: ViewKind; summary: string }> = {
  exec: {
    label: "Executive",
    kind: "exec",
    summary: "Release readiness, milestone health and the risks that need a decision.",
  },
  pm: {
    label: "Product manager",
    kind: "pm",
    summary: "What needs attention, how the sprint is going and a status update draft.",
  },
  em: {
    label: "Engineering manager",
    kind: "fleet",
    summary: "The agent fleet: who is stuck, who is stale, who is running out of budget.",
  },
  orchestrator: {
    label: "Orchestrator",
    kind: "fleet",
    summary: "Fleet capacity and the work waiting for an agent.",
  },
  reviewer: {
    label: "Reviewer",
    kind: "review",
    summary: "The review queue and the pull requests that need eyes.",
  },
};

export function isUiRole(value: string): value is UiRole {
  return (ROLE_ORDER as readonly string[]).includes(value);
}

/** Roles the server offers that this UI has a view for, in display order. */
export function visibleRoles(serverRoles: readonly string[]): UiRole[] {
  return ROLE_ORDER.filter((role) => serverRoles.includes(role));
}

/** `#/pm` -> `pm`; anything unknown or not offered falls back to the first offered role. */
export function roleFromHash(hash: string, offered: readonly UiRole[]): UiRole | undefined {
  const wanted = hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
  return isUiRole(wanted) && offered.includes(wanted) ? wanted : offered[0];
}

export function hashFor(role: UiRole): string {
  return `#/${role}`;
}

/**
 * The hash to rewrite the address bar to when the current one names no offered role
 * (`#/bogus`, `#`, a role this server does not offer); undefined when the URL is already honest.
 */
export function correctedHash(hash: string, offered: readonly UiRole[]): string | undefined {
  const shown = roleFromHash(hash, offered);
  if (shown === undefined) return undefined;
  const wanted = hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
  return wanted === shown ? undefined : hashFor(shown);
}
