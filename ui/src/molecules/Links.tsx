import { agentHref, taskHref } from "../lib/routes";

/** A task or issue as a link to its detail route: the number leads, the title follows. */
export function TaskLink({ number, title }: { number: number; title?: string }) {
  return (
    <a className="ref" href={taskHref(number)}>
      <span className="item-ref">#{number}</span>
      {title !== undefined && title !== "" ? ` ${title}` : null}
    </a>
  );
}

/** An agent as a link to its detail route. */
export function AgentLink({ id, name }: { id: string; name?: string }) {
  return (
    <a className="ref" href={agentHref(id)}>
      {name ?? <code className="agent-id">{id}</code>}
    </a>
  );
}
