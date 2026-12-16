export function Back({ to, children }: { to: string; children: string }) {
  return (
    <p className="page__back">
      <a href={to}>
        {"\u2190 "}
        {children}
      </a>
    </p>
  );
}
