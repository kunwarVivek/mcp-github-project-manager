import type { HttpRoute, HttpRouteDeps } from "./types";

/**
 * RFC 9728 Protected Resource Metadata. Public by design: it only tells clients
 * which authorization server to use. Registered only when an OAuth issuer is configured.
 */
export function oauthMetadataRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const protectedResource = deps.inboundAuth.protectedResource;
  if (!protectedResource) return [];
  return [
    {
      method: "GET",
      path: protectedResource.path,
      auth: "public",
      async handle(_req, _res, ctx) {
        ctx.json(200, protectedResource.metadata);
      },
    },
  ];
}
