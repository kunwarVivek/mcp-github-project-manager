import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "../atoms";
import { type AuthChallenge, type Discovery, tokenGuidance } from "../lib/auth";

/** The issuer and scopes named by the server's RFC 9728 document; empty when it cannot be read. */
async function fetchDiscovery(url: string, signal: AbortSignal): Promise<Discovery> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return {};
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return {};
    const servers = "authorization_servers" in body ? body.authorization_servers : undefined;
    const scopes = "scopes_supported" in body ? body.scopes_supported : undefined;
    return {
      ...(Array.isArray(servers) && typeof servers[0] === "string" ? { issuer: servers[0] } : {}),
      ...(Array.isArray(scopes)
        ? { scopesSupported: scopes.filter((s): s is string => typeof s === "string") }
        : {}),
    };
  } catch {
    return {};
  }
}

/** Shown when the server answers 401. The token goes to sessionStorage only. */
export function TokenPrompt({
  rejected,
  challenge,
  onSubmit,
}: {
  rejected: boolean;
  challenge: AuthChallenge;
  onSubmit(token: string): void;
}) {
  const [value, setValue] = useState("");
  const [discovery, setDiscovery] = useState<Discovery>({});
  useEffect(() => {
    if (challenge.resourceMetadata === undefined) return;
    const controller = new AbortController();
    void fetchDiscovery(challenge.resourceMetadata, controller.signal).then(setDiscovery);
    return () => controller.abort();
  }, [challenge.resourceMetadata]);
  const guidance = tokenGuidance(challenge, discovery);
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
        <p className="gate__text">{guidance.source}</p>
        <p className="gate__text">{guidance.writes}</p>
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
