import type { InboundAuthConfig } from "./createInboundAuthenticator";
import { SHARED_TOKEN_PRINCIPAL } from "./SharedBearerAuthenticator";

/** How callers of the HTTP surface authenticate, for dashboards and setup output. */
export interface AuthDescription {
  authMode: "token" | "oauth" | "none";
  /**
   * How the audit actor is named: `shared-token` for the static bearer (every
   * caller is the same principal), the JWT `sub` claim for OAuth. Absent when
   * nothing authenticates callers.
   */
  actor?: string;
}

const OAUTH_ACTOR = "JWT sub";

/**
 * Mirrors {@link createInboundAuthenticator}: OAuth wins the label when it is
 * configured (alongside a shared token, both are accepted); configured
 * credentials always beat `allowUnauthenticated`.
 */
export function describeAuth(
  config: Pick<InboundAuthConfig, "sharedToken" | "oauth">
): AuthDescription {
  const shared = Boolean(config.sharedToken?.());
  if (config.oauth) {
    return {
      authMode: "oauth",
      actor: shared ? `${OAUTH_ACTOR} or ${SHARED_TOKEN_PRINCIPAL}` : OAUTH_ACTOR,
    };
  }
  if (shared) return { authMode: "token", actor: SHARED_TOKEN_PRINCIPAL };
  return { authMode: "none" };
}
