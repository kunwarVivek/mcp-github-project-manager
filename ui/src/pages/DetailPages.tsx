import { type DetailRoute, hrefForView, routeTitle } from "../lib/routes";
import { AgentDetailPage } from "./AgentDetailPage";
import { Back } from "./Back";
import { InsightDetailPage } from "./InsightDetailPage";
import { MilestoneDetailPage } from "./MilestoneDetailPage";
import { PageFrame } from "./PageFrame";
import { TaskDetailPage } from "./TaskDetailPage";

const BACK = {
  agent: { to: hrefForView("em"), label: "Back to the fleet" },
  task: { to: hrefForView("pm"), label: "Back to attention" },
  milestone: { to: hrefForView("exec"), label: "Back to the release view" },
  insight: { to: hrefForView("pm"), label: "Back to attention" },
} as const;

/** Detail routes: one record, reachable from any list that names it. */
export function DetailPage({ route }: { route: DetailRoute }) {
  const back = BACK[route.kind];
  return (
    <PageFrame title={route.kind === "insight" ? "Insight" : routeTitle(route)}>
      <Back to={back.to}>{back.label}</Back>
      {route.kind === "task" ? <TaskDetailPage number={route.number} /> : null}
      {route.kind === "milestone" ? <MilestoneDetailPage number={route.number} /> : null}
      {route.kind === "insight" ? <InsightDetailPage id={route.id} /> : null}
      {route.kind === "agent" ? <AgentDetailPage id={route.id} /> : null}
    </PageFrame>
  );
}
