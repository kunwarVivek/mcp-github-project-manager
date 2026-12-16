import type { ReactNode } from "react";

export function PageFrame({
  title,
  summary,
  children,
}: {
  title: string;
  summary?: string;
  children: ReactNode;
}) {
  return (
    <div className="page">
      <header className="page__head">
        <h1 className="page__title">{title}</h1>
        {summary !== undefined ? <p className="page__summary">{summary}</p> : null}
      </header>
      {children}
    </div>
  );
}
