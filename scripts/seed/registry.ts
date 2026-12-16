import { domain as agents } from "./domains/agents";
import { domain as delivery } from "./domains/delivery";
import { domain as insight } from "./domains/insight";
import { domain as labelsMilestones } from "./domains/labels-milestones";
import { domain as preflight } from "./domains/preflight";
import { domain as project, coverage as projectCoverage } from "./domains/project";
import { domain as sprints, coverage as sprintsCoverage } from "./domains/sprints";
import {
  domain as workBreakdown,
  coverage as workBreakdownCoverage,
} from "./domains/work-breakdown";
import { journey as adminAi } from "./journeys/admin-ai";
import { journey as adminOps } from "./journeys/admin-ops";
import { journey as aiCoverage } from "./journeys/ai-coverage";
import { journey as budgetHolder } from "./journeys/budget-holder";
import { journey as crashResume } from "./journeys/crash-resume";
import { journey as execBrief } from "./journeys/exec-brief";
import { journey as execStatus } from "./journeys/exec-status";
import { journey as fleetBriefs } from "./journeys/fleet-briefs";
import { journey as fleetClaims } from "./journeys/fleet-claims";
import { journey as fleetRaceXproc } from "./journeys/fleet-race-xproc";
import { journey as historyTrends } from "./journeys/history-trends";
import { journey as insightCatalogue } from "./journeys/insight-catalogue";
import { journey as insightLifecycle } from "./journeys/insight-lifecycle";
import { journey as insightPreventive } from "./journeys/insight-preventive";
import { journey as loopE2e } from "./journeys/loop-e2e";
import { journey as opsActions } from "./journeys/ops-actions";
import { journey as opsPolicy } from "./journeys/ops-policy";
import { journey as opsReadiness } from "./journeys/ops-readiness";
import { journey as opsSurround } from "./journeys/ops-surround";
import { journey as orchestratorFleet } from "./journeys/orchestrator-fleet";
import { journey as pmBrief } from "./journeys/pm-brief";
import { journey as pmPlanningAi } from "./journeys/pm-planning-ai";
import { journey as pmPrdToTasks } from "./journeys/pm-prd-to-tasks";
import { journey as pmSprintPlanning } from "./journeys/pm-sprint-planning";
import { journey as pmStandup } from "./journeys/pm-standup";
import { journey as pmTriage } from "./journeys/pm-triage";
import { journey as policyAllowlist } from "./journeys/policy-allowlist";
import { journey as policyReadonly } from "./journeys/policy-readonly";
import { journey as registryLatency } from "./journeys/registry-latency";
import { journey as reviewGate } from "./journeys/review-gate";
import { journey as reviewerLoop } from "./journeys/reviewer-loop";
import { journey as surfaces } from "./journeys/surfaces";
import { journey as surfacesParity } from "./journeys/surfaces-parity";
import { journey as typedGuards } from "./journeys/typed-guards";
import { journey as workerLoop } from "./journeys/worker-loop";
import type { SeedDomain } from "./runtime/dag";
import type { SeedJourney } from "./runtime/journey";

/**
 * The only list of domains and journeys. DAG (fan-out, then fan-in):
 * preflight -> project -> labels-milestones -> work-breakdown -> {sprints, delivery, agents} -> insight,
 * with leaf coverage domains hanging off project, sprints and work-breakdown.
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
  projectCoverage,
  sprintsCoverage,
  workBreakdownCoverage,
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
  surfacesParity,
  policyReadonly,
  policyAllowlist,
  insightCatalogue,
  crashResume,
  fleetRaceXproc,
  budgetHolder,
  reviewGate,
  insightLifecycle,
  insightPreventive,
  historyTrends,
  execBrief,
  pmBrief,
  fleetBriefs,
  opsReadiness,
  typedGuards,
  pmPrdToTasks,
  pmTriage,
  pmPlanningAi,
  adminAi,
  opsActions,
  registryLatency,
  aiCoverage,
];
