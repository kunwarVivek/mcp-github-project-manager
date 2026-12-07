import { hashFor, ROLE_VIEWS, type UiRole } from "../lib/roles";

/** Role views as links (state lives in the URL hash), the current one marked for assistive tech. */
export function RoleNav({
  roles,
  current,
}: {
  roles: readonly UiRole[];
  current: UiRole | undefined;
}) {
  return (
    <nav className="rolenav" aria-label="Role views">
      <ul className="rolenav__list">
        {roles.map((role) => (
          <li key={role}>
            <a
              className="rolenav__link"
              href={hashFor(role)}
              aria-current={role === current ? "page" : undefined}
            >
              {ROLE_VIEWS[role].label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
