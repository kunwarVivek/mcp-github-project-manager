import { domain as agents } from "./domains/agents";
import { domain as delivery } from "./domains/delivery";
import { domain as insight } from "./domains/insight";
import { domain as labelsMilestones } from "./domains/labels-milestones";
import { domain as preflight } from "./domains/preflight";
import { domain as project } from "./domains/project";
import { domain as sprints } from "./domains/sprints";
import { domain as workBreakdown } from "./domains/work-breakdown";
import { journey as adminOps } from "./journeys/admin-ops";
import { journey as execStatus } from "./journeys/exec-status";
import { journey as fleetClaims } from "./journeys/fleet-claims";
import { journey as loopE2e } from "./journeys/loop-e2e";
import { journey as opsPolicy } from "./journeys/ops-policy";
import { journey as opsSurround } from "./journeys/ops-surround";
import { journey as orchestratorFleet } from "./journeys/orchestrator-fleet";
import { journey as pmSprintPlanning } from "./journeys/pm-sprint-planning";
import { journey as pmStandup } from "./journeys/pm-standup";
import { journey as reviewerLoop } from "./journeys/reviewer-loop";
import { journey as surfaces } from "./journeys/surfaces";
import { journey as workerLoop } from "./journeys/worker-loop";
import type { SeedDomain } from "./runtime/dag";
import type { SeedJourney } from "./runtime/journey";

/**
 * The only list of domains and journeys. DAG (fan-out, then fan-in):
 * preflight -> {labels-milestones, project} -> work-breakdown -> {sprints, delivery, agents} -> insight.
 */
export const domains: SeedDomain[] = [
  preflight,
  labelsMilestones,
  project,
  workBreakdown,
  sprints,
  delivery,
  agents,
  insight,
];

export const journeys: SeedJourney[] = [
  adminOps,
  pmStandup,
  pmSprintPlanning,
  execStatus,
  orchestratorFleet,
  workerLoop,
  reviewerLoop,
  loopE2e,
  fleetClaims,
  opsPolicy,
  opsSurround,
  surfaces,
];
