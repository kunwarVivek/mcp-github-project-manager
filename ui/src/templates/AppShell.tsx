import type { ReactNode, Ref } from "react";
import type { LiveStatus as Status } from "../lib/live";
import type { UiRole } from "../lib/roles";
import { LiveStatus, RoleNav } from "../organisms";

interface AppShellProps {
  project: string;
  version: string;
  roles: readonly UiRole[];
  current: UiRole | undefined;
  live: Status;
  mainRef: Ref<HTMLElement>;
  children: ReactNode;
}

/** Page frame: skip link, top bar, role navigation, and the read-only notice every view carries. */
export function AppShell({
  project,
  version,
  roles,
  current,
  live,
  mainRef,
  children,
}: AppShellProps) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar__inner">
          <p className="topbar__brand">Control room</p>
          <p className="topbar__project">
            {project}
            <span className="topbar__version">v{version}</span>
          </p>
          <LiveStatus status={live} />
        </div>
        <div className="topbar__inner topbar__inner--nav">
          <RoleNav roles={roles} current={current} />
          <p className="topbar__readonly">Read only: copy a call and send it from your agent.</p>
        </div>
      </header>
      <main className="main" id="main" tabIndex={-1} ref={mainRef}>
        {children}
      </main>
    </>
  );
}
