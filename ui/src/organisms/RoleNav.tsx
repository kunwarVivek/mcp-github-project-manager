import { VIEWS, type ViewId } from "../lib/roles";
import { hrefForView } from "../lib/routes";

/** Views as links (state lives in the URL hash), the current one marked for assistive tech. */
export function RoleNav({
  views,
  current,
}: {
  views: readonly ViewId[];
  current: ViewId | undefined;
}) {
  return (
    <nav className="rolenav" aria-label="Views">
      <ul className="rolenav__list">
        {views.map((view) => (
          <li key={view}>
            <a
              className="rolenav__link"
              href={hrefForView(view)}
              aria-current={view === current ? "page" : undefined}
            >
              {VIEWS[view].label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
