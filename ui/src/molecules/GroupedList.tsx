import { type ReactNode, useId, useState } from "react";
import { Button } from "../atoms";
import { boundGroup } from "../lib/grouping";

export interface ListGroup<T> {
  key: string;
  title: string;
  items: readonly T[];
  /** The group's true size when only part of it was loaded. */
  total?: number;
  /** One line under the title, e.g. the shared cause. */
  note?: ReactNode;
}

/**
 * Items grouped by cause or state, each group headed with its count and bounded to `limit`
 * rows with an honest "N more". Empty groups are not drawn.
 */
export function GroupedList<T>({
  groups,
  renderItem,
  itemKey,
  limit = 5,
  empty = "Nothing here.",
}: {
  groups: ReadonlyArray<ListGroup<T>>;
  renderItem: (item: T) => ReactNode;
  itemKey: (item: T) => string;
  limit?: number;
  empty?: ReactNode;
}) {
  const present = groups.filter((g) => Math.max(g.total ?? 0, g.items.length) > 0);
  if (present.length === 0) return <p className="grouped__empty">{empty}</p>;
  return (
    <div className="grouped">
      {present.map((group) => (
        <Group
          key={group.key}
          group={group}
          renderItem={renderItem}
          itemKey={itemKey}
          limit={limit}
        />
      ))}
    </div>
  );
}

function Group<T>({
  group,
  renderItem,
  itemKey,
  limit,
}: {
  group: ListGroup<T>;
  renderItem: (item: T) => ReactNode;
  itemKey: (item: T) => string;
  limit: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const titleId = useId();
  const bounded = boundGroup(group.items, limit, { total: group.total, expanded });
  return (
    <section className="grouped__group" aria-labelledby={titleId}>
      <h3 className="grouped__title" id={titleId}>
        {group.title} <span className="grouped__count num">{bounded.count}</span>
      </h3>
      {group.note !== undefined ? <p className="grouped__note">{group.note}</p> : null}
      <ul className="grouped__list" id={listId}>
        {bounded.visible.map((item) => (
          <li className="grouped__item" key={itemKey(item)}>
            {renderItem(item)}
          </li>
        ))}
      </ul>
      {bounded.hidden > 0 ? (
        <Button
          className="grouped__more"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(true)}
        >
          {bounded.hidden} more
        </Button>
      ) : expanded && group.items.length > limit ? (
        <Button
          className="grouped__more"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(false)}
        >
          Show fewer
        </Button>
      ) : null}
      {bounded.unloaded > 0 ? (
        <p className="grouped__unloaded">{bounded.unloaded} more not loaded</p>
      ) : null}
    </section>
  );
}
