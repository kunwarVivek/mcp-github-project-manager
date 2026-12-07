const KEY = "gpm.dashboard.token";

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
