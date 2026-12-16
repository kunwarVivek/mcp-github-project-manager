import type { ProjectOption } from "../lib/project";

/**
 * Picks which GitHub Project every page is about. The choice lives in the URL, so a link carries
 * it. With one project (or none listed) it shows the name instead of a control with nothing to pick.
 */
export function ProjectSwitcher({
  options,
  value,
  onChange,
  failed,
}: {
  options: readonly ProjectOption[];
  /** The selected project id, or undefined for the server default. */
  value: string | undefined;
  onChange(projectId: string): void;
  /** The project list could not be read; the current project stays usable. */
  failed?: boolean;
}) {
  const current = value ?? options.find((option) => option.isDefault)?.id ?? options[0]?.id;
  if (options.length <= 1) {
    return (
      <p className="projectswitch">
        <span className="projectswitch__label">Project</span>{" "}
        <span>
          {options[0]?.label ?? (failed ? "Project list unavailable" : "Default project")}
        </span>
      </p>
    );
  }
  return (
    <div className="projectswitch">
      <label className="projectswitch__label" htmlFor="project-switcher">
        Project
      </label>{" "}
      <select
        id="project-switcher"
        className="projectswitch__select"
        value={current}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.isDefault ? `${option.label} (default)` : option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
