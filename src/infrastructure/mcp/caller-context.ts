import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The authenticated principal of the remote request in flight (`POST /mcp`).
 * Scoped per request, so concurrent clients never see each other's identity.
 */
const requestPrincipal = new AsyncLocalStorage<string | undefined>();

/** Runs `fn` with `principal` as the acting caller for every call it makes. */
export function runAsCaller<T>(principal: string | undefined, fn: () => T): T {
  return requestPrincipal.run(principal, fn);
}

/** The principal of the remote request in flight; undefined on stdio or when the credential has no subject. */
export function currentPrincipal(): string | undefined {
  return requestPrincipal.getStore();
}
