import { useId } from "react";
import { Button } from "../atoms";

export interface FilterSpec {
  id: string;
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  /** The selected option; undefined = no filter on this dimension. */
  value: string | undefined;
  /** Label of the "no filter" choice. */
  anyLabel?: string;
}

/** Labelled selects, one per dimension, with a reset that appears only while a filter is on. */
export function FilterBar({
  label,
  filters,
  onChange,
  onReset,
}: {
  /** Names the group for assistive tech: "Filter insights". */
  label: string;
  filters: readonly FilterSpec[];
  onChange(id: string, value: string | undefined): void;
  onReset?(): void;
}) {
  const prefix = useId();
  const active = filters.filter((f) => f.value !== undefined).length;
  return (
    <fieldset className="filterbar">
      <legend className="sr-only">{label}</legend>
      {filters.map((filter) => {
        const selectId = `${prefix}-${filter.id}`;
        return (
          <div className="filterbar__field" key={filter.id}>
            <label className="filterbar__label" htmlFor={selectId}>
              {filter.label}
            </label>
            <select
              className="filterbar__select"
              id={selectId}
              value={filter.value ?? ""}
              onChange={(event) => onChange(filter.id, event.target.value || undefined)}
            >
              <option value="">{filter.anyLabel ?? "Any"}</option>
              {filter.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        );
      })}
      {onReset !== undefined && active > 0 ? (
        <Button className="filterbar__reset" onClick={onReset}>
          Clear {active === 1 ? "filter" : `${active} filters`}
        </Button>
      ) : null}
    </fieldset>
  );
}
