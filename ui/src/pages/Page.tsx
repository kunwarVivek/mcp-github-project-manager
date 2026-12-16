import { isUiRole } from "../lib/roles";
import { isViewRoute, type Route } from "../lib/routes";
import { DetailPage } from "./DetailPages";
import { OpsPage } from "./OpsPage";
import { RolePage } from "./RolePage";

/** The page for a route; the route kind alone picks it. */
export function Page({ route }: { route: Route }) {
  if (!isViewRoute(route)) return <DetailPage route={route} />;
  return isUiRole(route.kind) ? <RolePage role={route.kind} /> : <OpsPage />;
}
