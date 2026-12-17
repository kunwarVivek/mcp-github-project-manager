const KEY = "gpm.dashboard.token";

/** What the server's 401 says about how to authenticate. */
export interface AuthChallenge {
  mode: "oauth" | "token";
  /** RFC 9728 document naming the issuer; present only when OAuth is configured. */
  resourceMetadata?: string;
}

/**
 * The server advertises `resource_metadata` in `WWW-Authenticate` only when an OAuth issuer is
 * configured, so its presence tells OAuth from the shared token before the viewer has any token.
 */
export function parseChallenge(header: string | null | undefined): AuthChallenge {
  const url = header?.match(/resource_metadata="([^"]+)"/)?.[1];
  return url === undefined ? { mode: "token" } : { mode: "oauth", resourceMetadata: url };
}

export interface TokenGuidance {
  /** Where the token comes from. */
  source: string;
  /** What writes need. */
  writes: string;
}

/** What the server's RFC 9728 discovery document tells the prompt. */
export interface Discovery {
  issuer?: string;
  scopesSupported?: readonly string[];
}

const DEFAULT_WRITE_SCOPE = "dashboard:write";

/** The advertised scope that names a write, when exactly one does; the operator may have renamed it. */
function writeScopeOf(scopes: readonly string[] | undefined): string | undefined {
  const writes = (scopes ?? []).filter((scope) => /write/i.test(scope));
  return writes.length === 1 ? writes[0] : undefined;
}

/** Mode-specific words for the token prompt. */
export function tokenGuidance(challenge: AuthChallenge, discovery: Discovery = {}): TokenGuidance {
  if (challenge.mode === "oauth") {
    const scope = writeScopeOf(discovery.scopesSupported);
    return {
      source: `Paste an access token (JWT) issued by ${discovery.issuer ?? "this server's OAuth issuer"}. Get it from that issuer's token endpoint; it expires, so you will be asked again when it does.`,
      writes:
        scope === undefined
          ? `Acknowledging and snoozing need the dashboard write scope (default ${DEFAULT_WRITE_SCOPE}) on the token; without it you can read but not change anything.`
          : `Acknowledging and snoozing need the ${scope} scope on the token; without it you can read but not change anything.`,
    };
  }
  return {
    source:
      "Ask the operator for the shared token (the server's EVENTS_AUTH_TOKEN) and paste it here.",
    writes: "With the shared token, acknowledging and snoozing work for every viewer.",
  };
}

/** The bearer token lives in sessionStorage only: it dies with the tab and is never written to disk. */
export interface TokenStore {
  get(): string | undefined;
  set(token: string): void;
  clear(): void;
}

export function createTokenStore(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">
): TokenStore {
  return {
    get() {
      try {
        const value = storage.getItem(KEY);
        return value === null || value === "" ? undefined : value;
      } catch {
        return undefined; // storage blocked: the token then lives only for this page load
      }
    },
    set(token) {
      try {
        storage.setItem(KEY, token.trim());
      } catch {
        /* blocked storage: caller keeps the token in memory */
      }
    },
    clear() {
      try {
        storage.removeItem(KEY);
      } catch {
        /* nothing stored */
      }
    },
  };
}
