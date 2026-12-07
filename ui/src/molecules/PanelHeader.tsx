import type { ReactNode } from "react";

export function PanelHeader({
  id,
  title,
  description,
  aside,
}: {
  id: string;
  title: string;
  description?: string;
  aside?: ReactNode;
}) {
  return (
    <header className="panel-header">
      <div>
        <h2 id={id} className="panel-header__title">
          {title}
        </h2>
        {description ? <p className="panel-header__text">{description}</p> : null}
      </div>
      {aside ? <div className="panel-header__aside">{aside}</div> : null}
    </header>
  );
}
