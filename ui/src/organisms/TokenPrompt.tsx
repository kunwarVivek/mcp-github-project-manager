import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "../atoms";

/** Shown when the server answers 401. The token goes to sessionStorage only. */
export function TokenPrompt({
  rejected,
  onSubmit,
}: {
  rejected: boolean;
  onSubmit(token: string): void;
}) {
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim() !== "") onSubmit(value.trim());
  };

  return (
    <main className="gate" id="main">
      <form className="gate__form" onSubmit={submit} aria-labelledby="gate-title">
        <h1 id="gate-title" className="gate__title">
          Connect to the control room
        </h1>
        <p className="gate__text">
          This server asks for a bearer token. It is kept in this tab only and cleared when you
          close it.
        </p>
        {rejected ? (
          <p className="notice notice--caution" role="alert">
            The server rejected that token. Check it and try again.
          </p>
        ) : null}
        <label className="field" htmlFor="token">
          <span className="field__label">Access token</span>
          <input
            ref={input}
            id="token"
            className="field__input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        <Button type="submit" variant="primary" disabled={value.trim() === ""}>
          Connect
        </Button>
      </form>
    </main>
  );
}
