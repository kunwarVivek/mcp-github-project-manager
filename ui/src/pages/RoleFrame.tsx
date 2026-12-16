import type { ReactNode } from "react";
import { type UiRole, VIEWS } from "../lib/roles";
import { PageFrame } from "./PageFrame";

/** A role's page: its title and promise, then the panels in the order the role decides in. */
export function RoleFrame({ audience, children }: { audience: UiRole; children: ReactNode }) {
  return (
    <PageFrame title={VIEWS[audience].label} summary={VIEWS[audience].summary}>
      <div className="page__grid">{children}</div>
    </PageFrame>
  );
}
