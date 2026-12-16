/**
 * Typed contract for `ctx.shared`: the ids one domain produces and later
 * domains and journeys consume (fan-in). Every domain writes through `put`
 * and reads through `need`, so a missing upstream value fails with the key
 * and the domain that should have produced it, not with `undefined` deep in
 * a later call. Values must stay JSON-serializable (they persist to
 * manifest.json so `journey --run-id` can run later).
 */

import type { AiMode } from "./runtime/ai-mode";

export interface IssueRef {
  number: number;
  /** GitHub node id (I_...), when the product returned it. */
  nodeId?: string;
  /** Project item id (PVTI_...), once added to the seed project. */
  itemId?: string;
  title: string;
}

export interface MilestoneRef {
  number: number;
  nodeId?: string;
  title: string;
  dueOn: string;
}

export interface AgentRef {
  agentId: string;
  name: string;
  role: string;
}

export interface SharedSchema {
  /** preflight */
  "preflight.owner": string;
  "preflight.repo": string;
  "preflight.aiAvailable": boolean;
  /** The SEED_AI mode this run verified against the server: off | fake | claude-cli | provider. */
  "preflight.aiMode": AiMode;
  /** labels-milestones */
  "labels.runTag": string;
  "labels.all": string[];
  "milestones.mvp": MilestoneRef;
  "milestones.ga": MilestoneRef;
  /**
   * Fixtures whose slip is real: a milestone already past due with open issues, and one due in a
   * few days whose open scope cannot finish at the throughput its board shows.
   */
  "slip.overdue": { milestone: MilestoneRef; issues: number[] };
  "slip.tight": { milestone: MilestoneRef; open: number[]; closed: number[] };
  /** project */
  "project.id": string;
  "project.number": number;
  "project.title": string;
  "project.fieldIds": Record<string, string>;
  /** work-breakdown */
  "work.prd": IssueRef;
  "work.epics": IssueRef[];
  "work.stories": IssueRef[];
  "work.tasks": IssueRef[];
  /** Issue numbers forming the blocked chain, root blocker first. */
  "work.blockedChain": number[];
  /** sprints */
  "sprints.current": { id: string; title: string };
  "sprints.next": { id: string; title: string };
  /** delivery */
  "delivery.branch": string;
  "delivery.prNumber": number;
  "delivery.releaseTag": string;
  /** agents */
  "agents.pm": AgentRef;
  "agents.engineerA": AgentRef;
  "agents.engineerB": AgentRef;
  "agents.reviewer": AgentRef;
  /** Issue numbers completed through the review loop. */
  "agents.completedTasks": number[];
}

export type SharedKey = keyof SharedSchema;

/** Domain that produces each key, for the error a missing value raises. */
const PRODUCER: Record<string, string> = {
  preflight: "preflight",
  labels: "labels-milestones",
  milestones: "labels-milestones",
  slip: "labels-milestones",
  project: "project",
  work: "work-breakdown",
  sprints: "sprints",
  delivery: "delivery",
  agents: "agents",
};

export function put<K extends SharedKey>(
  shared: Map<string, unknown>,
  key: K,
  value: SharedSchema[K]
): void {
  shared.set(key, value);
}

export function need<K extends SharedKey>(shared: Map<string, unknown>, key: K): SharedSchema[K] {
  if (!shared.has(key)) {
    const producer = PRODUCER[key.split(".")[0]] ?? "unknown";
    throw new Error(`seed state "${key}" is missing: domain "${producer}" did not produce it`);
  }
  return shared.get(key) as SharedSchema[K];
}

export function maybe<K extends SharedKey>(
  shared: Map<string, unknown>,
  key: K
): SharedSchema[K] | undefined {
  return shared.get(key) as SharedSchema[K] | undefined;
}
