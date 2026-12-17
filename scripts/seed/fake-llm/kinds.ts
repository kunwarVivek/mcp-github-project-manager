import { generate, itemsOf, type JsonSchema, propertyNames } from "./schema";

/**
 * The model the seed talks to when `SEED_AI=fake`: one deterministic answer per
 * kind of prompt. A kind is recognized by the schema the product asks for (the
 * product states the shape it wants, so the shape is the contract); the prompt
 * supplies the facts the answer is built from (the PRD's features, the label
 * catalog, the backlog items), so the answers stay grounded in what the product
 * actually sent.
 *
 * Some answers are deliberately imperfect: they carry a label, an issue
 * reference, a milestone or a dependency edge that does not exist. The product
 * must drop those and say so; the seed asserts that, not just the happy path.
 */

export interface ModelRequest {
  system: string;
  user: string;
  /** The JSON schema the product asked the answer to match, when it asked for one. */
  schema?: JsonSchema;
}

export interface ModelAnswer {
  kind: string;
  /** Present when a schema was requested. */
  value?: unknown;
  /** Present for a plain-text request. */
  text?: string;
}

/** The label the model invents in every labelling answer. */
export const INVENTED_LABEL = "invented-label-xyz";
/** The issue reference the model invents in an enrichment. */
export const INVENTED_ISSUE = "#999999";
/** The milestone the model invents in an enrichment. */
export const INVENTED_MILESTONE = "Nonexistent milestone";
/** A PRD text carrying this token makes the plan the model returns contain an unknown and a circular dependency. */
export const FAULT_INVALID_EDGES = "SEED-FAULT:invalid-edges";
/** The project item the model invents in a roadmap plan: not an item of the project, so it is never written. */
export const INVENTED_ITEM = "PVTI_invented_item_999";
/** The related issue the model invents in a dependency analysis: not a candidate, so it is dropped. */
export const INVENTED_RELATED = "invented-related-999";
/** Title stem of the milestones the model plans for a project (followed by ` 1`, ` 2`). */
export const INVENTED_ROADMAP_MILESTONE = "Seed roadmap milestone";

type Category = "bug" | "documentation" | "feature" | "task";

const PRIORITY_VALUE: Record<string, number> = {
  critical: 0.95,
  high: 0.8,
  medium: 0.55,
  low: 0.3,
};

function lastMatch(text: string, re: RegExp): RegExpExecArray | undefined {
  let found: RegExpExecArray | undefined;
  for (const m of text.matchAll(re)) found = m;
  return found;
}

/** The label names a prompt lists (the product's grounding catalog or the suggest_labels list). */
export function labelCatalog(user: string): string[] {
  const headers = [
    "Existing repository labels (use only these):\n",
    "Available Repository Labels:\n",
  ];
  for (const header of headers) {
    const at = user.lastIndexOf(header);
    if (at < 0) continue;
    const names: string[] = [];
    for (const line of user.slice(at + header.length).split("\n")) {
      if (line.trim() === "") break;
      if (/^\(|^…|^\.\.\./.test(line)) continue;
      const bare = line.replace(/^- /, "");
      const name = (bare.split(" — ")[0] ?? bare).split(": ")[0] ?? bare;
      if (name.trim() !== "") names.push(name.trim());
    }
    return names;
  }
  return [];
}

/** The part of a prompt that describes the issue the answer is about. */
export function issueText(user: string): string {
  const titled = user.lastIndexOf("Issue Title:");
  if (titled >= 0) {
    const end = user.indexOf("Available Repository Labels:", titled);
    return user.slice(titled, end < 0 ? undefined : end);
  }
  const plain = lastMatch(user, /\nIssue: /g);
  return plain ? user.slice(plain.index) : user;
}

export function categoryOf(text: string): Category {
  if (
    /\b(bug|errors?|crash(es|ed)?|exception|stack ?trace|fails?|failing|broken|regression|500)\b/i.test(
      text
    )
  )
    return "bug";
  if (/\b(docs?|documentation|readme)\b/i.test(text)) return "documentation";
  if (/\b(feature|support|allow|would like|request|enhancement|add)\b/i.test(text))
    return "feature";
  return "task";
}

export function priorityOf(text: string): "critical" | "high" | "medium" | "low" {
  if (/\b(outage|data loss|security|critical|p0|production down)\b/i.test(text)) return "critical";
  if (/\b(500|errors?|fails?|broken|crash(es|ed)?|urgent|p1)\b/i.test(text)) return "high";
  if (/\b(typo|cosmetic|nice to have|minor)\b/i.test(text)) return "low";
  return "medium";
}

/** The catalog label that fits a category, the way a person scanning the list would pick it. */
export function labelFor(catalog: readonly string[], category: Category): string | undefined {
  const rules: Record<Category, RegExp[]> = {
    bug: [/^bug$/i, /bug/i],
    documentation: [/^documentation$/i, /doc/i],
    feature: [/^enhancement$/i, /^feature$/i, /feature|enhancement/i],
    task: [],
  };
  for (const re of rules[category]) {
    const hit = catalog.find((name) => re.test(name));
    if (hit) return hit;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// PRD and task plan
// ---------------------------------------------------------------------------

interface PrdFeature {
  title: string;
  priority: string;
  complexity: number;
}

function stripTag(title: string): string {
  return title
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function shortTopic(idea: string): string {
  const first = idea.split(/\n\n|[.,;]/)[0]?.trim() ?? idea;
  return first.length > 60 ? `${first.slice(0, 57).trim()}...` : first;
}

function ideaOf(user: string): string {
  const at = user.indexOf("Project Idea: ");
  const rest = at < 0 ? user : user.slice(at + "Project Idea: ".length);
  const ends = ["\nTarget Users:", "\nIndustry Context:"]
    .map((marker) => rest.indexOf(marker))
    .filter((i) => i >= 0);
  return (ends.length === 0 ? rest : rest.slice(0, Math.min(...ends))).trim();
}

function prdAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const base = generate(schema) as Record<string, unknown>;
  const revising = req.user.includes("Current PRD:");
  const idea = revising ? "" : ideaOf(req.user);
  const industry = /INDUSTRY CONTEXT \(write the PRD for this domain\):\n([^\n]+)/.exec(
    req.user
  )?.[1];
  const researched = req.user.includes("MARKET RESEARCH");

  let topic: string;
  let features: PrdFeature[];
  let objectives: string[];
  if (revising) {
    const current = req.user.slice(req.user.indexOf("Current PRD:") + "Current PRD:".length);
    topic = stripTag(/^\s*# (.+)$/m.exec(current)?.[1] ?? "product").replace(/^PRD:\s*/i, "");
    features = prdFeatures(current);
    const focus = /Focus Areas: ([^\n]+)/.exec(req.user)?.[1] ?? "general improvements";
    const type = /Enhancement Type: ([^\n]+)/.exec(req.user)?.[1] ?? "comprehensive";
    objectives = [`Revision (${type.trim()}): ${focus.trim()}`];
    features.push({ title: `${topic}: ${focus.trim()}`, priority: "high", complexity: 4 });
  } else {
    topic = shortTopic(idea);
    features = [
      { title: `${topic}: core workflow`, priority: "high", complexity: 5 },
      { title: `${topic}: audit trail and reporting`, priority: "medium", complexity: 4 },
      { title: `${topic}: operator controls`, priority: "medium", complexity: 3 },
    ];
    objectives = [`Deliver ${topic}`, "Keep every change auditable"];
  }

  const overview = revising
    ? `Revised plan for ${topic}.`
    : `${shortTopic(idea)}.${industry ? ` Written for the ${industry.trim()} industry.` : ""}`;
  return {
    ...base,
    overview,
    objectives,
    scope: {
      inScope: [topic],
      outOfScope: ["Anything not named in the objectives"],
      assumptions: researched
        ? ["Market assumptions from the research notes hold"]
        : ["Existing platform services are reused"],
      constraints: industry
        ? [`Regulatory context: ${industry.trim()}`]
        : ["Ships within the quarter"],
    },
    userJourney: `A user of ${topic} completes the core workflow and can audit it afterwards.`,
    features: features.map((f, i) => ({
      id: `feature-${i + 1}`,
      title: f.title,
      description: `${f.title} for ${topic}.`,
      priority: f.priority,
      userStories: [`As a user I want ${f.title.toLowerCase()} so that the work is traceable`],
      acceptanceCriteria: [
        `${f.title} works end to end`,
        `${f.title} is covered by an automated test`,
      ],
      estimatedComplexity: f.complexity,
      dependencies: [],
    })),
    technicalRequirements: [
      {
        id: "tech-1",
        category: "security",
        requirement: "Every state change is attributed to an actor",
        rationale: "Auditability",
        priority: "high",
      },
    ],
    timeline: "6 weeks",
    milestones: ["Design complete", "Feature complete", "Released"],
    successMetrics: ["Zero duplicate side effects", "Every change is auditable"],
    targetUsers: [
      {
        id: "persona-1",
        name: "Operator",
        description: `Runs ${topic} day to day`,
        goals: ["Finish the workflow quickly"],
        painPoints: ["Manual follow-ups"],
        technicalLevel: "intermediate",
      },
    ],
    tags: ["seed-fake-llm"],
  };
}

function prdFeatures(text: string): PrdFeature[] {
  return [
    ...text.matchAll(/^### (.+?) \((critical|high|medium|low), complexity: (\d+)\)\s*$/gm),
  ].map((m) => ({
    title: m[1] ?? "",
    priority: m[2] ?? "medium",
    complexity: Math.min(10, Math.max(1, Number(m[3]))),
  }));
}

interface PlannedTask {
  id: string;
  title: string;
  priority: string;
  complexity: number;
  dependsOn: string[];
}

function taskPlan(user: string): PlannedTask[] {
  const marker = user.indexOf("PRD Content:");
  const content = marker < 0 ? user : user.slice(marker + "PRD Content:".length);
  const topic = stripTag(/^\s*# (.+)$/m.exec(content)?.[1] ?? "product").replace(/^PRD:\s*/i, "");
  const found = prdFeatures(content);
  const features: PrdFeature[] =
    found.length > 0
      ? found
      : ["core workflow", "audit trail", "operator reporting"].map((name) => ({
          title: `${topic}: ${name}`,
          priority: "medium",
          complexity: 4,
        }));
  const maxTasks = Number(/Maximum Tasks: (\d+)/.exec(user)?.[1] ?? 30);

  const plan: PlannedTask[] = [
    {
      id: "task-1",
      title: `Design the ${topic} data model and API contract`,
      priority: "high",
      complexity: 3,
      dependsOn: [],
    },
  ];
  for (const [i, f] of features.entries()) {
    plan.push({
      id: `task-${i + 2}`,
      title: `Implement ${f.title}`,
      priority: f.priority,
      complexity: f.complexity,
      dependsOn: ["task-1"],
    });
  }
  const last = `task-${features.length + 2}`;
  plan.push({
    id: last,
    title: `Verify and release ${topic}`,
    priority: "medium",
    complexity: 3,
    dependsOn: features.map((_, i) => `task-${i + 2}`),
  });

  const kept = plan.slice(0, Math.max(3, maxTasks));
  const ids = new Set(kept.map((t) => t.id));
  for (const t of kept) t.dependsOn = t.dependsOn.filter((d) => ids.has(d));
  if (user.includes(FAULT_INVALID_EDGES) && kept.length >= 3) {
    // The model's mistakes: an edge to a task that does not exist, and an edge that closes a cycle.
    kept[kept.length - 2].dependsOn.push("task-999");
    kept[0].dependsOn.push(kept[kept.length - 1].id);
  }
  return kept;
}

/** The tasks of a feature expansion (add_feature): design, build, verify, each depending on the one before. */
function featurePlan(user: string): PlannedTask[] {
  const feature = /^Feature: (.+)$/m.exec(user)?.[1]?.trim() ?? "feature";
  return [
    {
      id: "task-1",
      title: `Design ${feature}`,
      priority: "high",
      complexity: 3,
      dependsOn: [],
    },
    {
      id: "task-2",
      title: `Implement ${feature}`,
      priority: "high",
      complexity: 5,
      dependsOn: ["task-1"],
    },
    {
      id: "task-3",
      title: `Test and release ${feature}`,
      priority: "medium",
      complexity: 3,
      dependsOn: ["task-2"],
    },
  ];
}

function tasksAnswer(req: ModelRequest, schema: JsonSchema, itemSchema: JsonSchema): unknown {
  const root = generate(schema) as Record<string, unknown>;
  const template = generate(itemSchema, schema) as Record<string, unknown>;
  const hoursByComplexity = (c: number) => Math.max(2, c * 2);
  const plan = req.user.includes("Break down the following approved feature")
    ? featurePlan(req.user)
    : taskPlan(req.user);
  const elements = plan.map((t) => ({
    ...template,
    id: t.id,
    title: t.title,
    description: `${t.title}. Part of the generated plan.`,
    priority: t.priority,
    complexity: t.complexity,
    estimatedHours: hoursByComplexity(t.complexity),
    aiGenerated: true,
    subtasks: [],
    dependencies: t.dependsOn.map((id) => ({
      id,
      type: "depends_on",
      description: `Needs ${id} first`,
    })),
    acceptanceCriteria: [
      { id: `${t.id}-ac-1`, description: `${t.title} is demonstrated working`, completed: false },
      { id: `${t.id}-ac-2`, description: "Covered by an automated test", completed: false },
    ],
    tags: ["seed-ai-plan"],
  }));
  return { ...root, elements };
}

// ---------------------------------------------------------------------------
// Sprint planning
// ---------------------------------------------------------------------------

function backlogItems(user: string): Array<{ id: string; title: string; priority: string }> {
  const items: Array<{ id: string; title: string; priority: string }> = [];
  const lines = user.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\d+\. \[([^\]]+)\] (.+)$/.exec(lines[i] ?? "");
    if (!m) continue;
    let priority = "medium";
    for (let j = i + 1; j < lines.length && !/^\d+\. \[/.test(lines[j] ?? ""); j++) {
      const p = /Current priority: (\w+)/.exec(lines[j] ?? "");
      if (p) priority = p[1] ?? priority;
    }
    items.push({ id: m[1] ?? "", title: m[2] ?? "", priority });
  }
  return items;
}

function businessGoals(user: string): string[] {
  const at = user.indexOf("Business Goals:\n");
  if (at < 0) return [];
  const goals: string[] = [];
  for (const line of user.slice(at + "Business Goals:\n".length).split("\n")) {
    const m = /^\d+\. (.+)$/.exec(line);
    if (!m) break;
    goals.push(m[1] ?? "");
  }
  return goals;
}

const words = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z]{5,}/g) ?? []);

function businessValueAnswer(req: ModelRequest): unknown {
  const goalWords = new Set(businessGoals(req.user).flatMap((g) => [...words(g)]));
  return {
    items: backlogItems(req.user).map((item) => {
      const aligned = [...words(item.title)].some((w) => goalWords.has(w));
      const value = Math.min(1, (PRIORITY_VALUE[item.priority] ?? 0.55) + (aligned ? 0.15 : 0));
      return {
        itemId: item.id,
        businessValue: value,
        reasoning: aligned
          ? `Advances a stated business goal (${item.priority} priority)`
          : `${item.priority} priority, no stated goal advanced`,
      };
    }),
    tradeoffs: ["Items that advance a stated goal are ranked ahead of equal-priority work"],
  };
}

/**
 * Sprint risk grounded on the prompt's own numbers: an over-committed sprint carries a capacity risk
 * that names every item, big items carry a technical risk, and every risk has a mitigation.
 */
function riskAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const base = generate(schema) as Record<string, unknown>;
  const items = [...req.user.matchAll(/^\d+\. \[([^\]]+)\] .+ \((\d+) pts\)/gm)].map((m) => ({
    id: m[1] ?? "",
    points: Number(m[2]),
  }));
  const percent = /Utilization: (\d+)%/.exec(req.user)?.[1];
  const utilization = percent === undefined ? undefined : Number(percent) / 100;
  const heavy = items.filter((i) => i.points >= 8);

  const risks: Array<Record<string, unknown>> = [];
  const mitigations: Array<Record<string, unknown>> = [];
  if (utilization !== undefined && utilization > 1) {
    risks.push({
      id: "risk-capacity",
      category: "capacity",
      title: "Sprint overcommitment",
      description: `The sprint is at ${percent}% of the recommended capacity`,
      probability: utilization > 1.3 ? "high" : "medium",
      impact: "high",
      relatedItems: items.map((i) => i.id),
    });
    mitigations.push({
      riskId: "risk-capacity",
      strategy: "mitigate",
      action: "Defer the lowest-priority item",
      effort: "low",
      effectiveness: 0.8,
    });
  }
  if (heavy.length > 0) {
    risks.push({
      id: "risk-technical",
      category: "technical",
      title: "Large items are hard to estimate",
      description: `${heavy.length} item(s) of 8 points or more`,
      probability: "medium",
      impact: "medium",
      relatedItems: heavy.map((i) => i.id),
    });
    mitigations.push({
      riskId: "risk-technical",
      strategy: "mitigate",
      action: "Split the large items before the sprint starts",
      effort: "medium",
      effectiveness: 0.7,
    });
  }
  const over =
    utilization !== undefined && utilization > 1 ? 40 + Math.min(30, (utilization - 1) * 100) : 0;
  const score = Math.min(100, Math.round(15 + over + heavy.length * 10));
  return {
    ...base,
    overallRisk: score >= 60 ? "high" : score >= 35 ? "medium" : "low",
    riskScore: score,
    risks,
    mitigations,
    reasoning:
      risks.length === 0
        ? "The sprint fits its capacity and has no large items."
        : `${risks.length} risk(s) found from the sprint's load and item sizes.`,
  };
}

// ---------------------------------------------------------------------------
// Feature, task and roadmap intelligence
// ---------------------------------------------------------------------------

function featureAnalysisAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const idea = /^Feature Request: (.+)$/m.exec(req.user)?.[1]?.trim() ?? "the feature";
  const description = /^Description: (.+)$/m.exec(req.user)?.[1]?.trim() ?? "";
  return {
    ...(generate(schema) as Record<string, unknown>),
    analysis: `${idea}: worth building. ${description}`,
    recommendation: "approve",
    priority: priorityOf(`${idea} ${description}`),
    complexity: 4,
    estimatedEffort: 24,
    risks: [`The scope of "${idea}" may grow`],
    dependencies: [],
  };
}

/** Concerns that make a task bigger; the model scores a task by how many its text carries. */
const COMPLEXITY_CONCERNS =
  /\b(payments?|ledger|migrat\w*|distributed|idempoten\w*|concurren\w*|pci|audit\w*|encrypt\w*|integrat\w*|reconcil\w*|settle\w*)\b/gi;

function complexityAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const title = /^Task: (.+)$/m.exec(req.user)?.[1]?.trim() ?? "the task";
  const description = /^Description: ([\s\S]*?)\nCurrent Estimate:/m.exec(req.user)?.[1] ?? "";
  const concerns = [
    ...new Set(
      [...`${title} ${description}`.matchAll(COMPLEXITY_CONCERNS)].map((m) =>
        (m[1] ?? "").toLowerCase()
      )
    ),
  ];
  const complexity = Math.min(10, Math.max(1, Math.round(2 + concerns.length * 1.5)));
  return {
    ...(generate(schema) as Record<string, unknown>),
    complexity,
    estimatedHours: complexity * 4,
    analysis: `${title} scores ${complexity}/10: ${concerns.length} concern(s) (${concerns.join(", ") || "none"}).`,
    riskFactors: concerns.map((c) => `Touches ${c}`),
    recommendations: complexity >= 7 ? ["Split it into subtasks"] : ["Ship it as one change"],
  };
}

function subtasksAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const title = /^Task: (.+)$/m.exec(req.user)?.[1]?.trim() ?? "the task";
  const parent = Number(/^Current Complexity: (\d+)/m.exec(req.user)?.[1] ?? 6);
  const part = Math.max(1, Math.round(parent / 3));
  const steps: Array<[string, number]> = [
    [`Design ${title}`, 2],
    [`Implement ${title}`, 6],
    [`Test ${title} end to end`, 4],
    [`Document and release ${title}`, 2],
  ];
  return {
    ...(generate(schema) as Record<string, unknown>),
    subtasks: steps.map(([name, hours]) => ({
      title: name,
      description: `${name} (part of ${title}).`,
      complexity: part,
      estimatedHours: hours,
    })),
  };
}

/** Requirement lines of free text (bullets or numbered), each one a requirement. */
function requirementsAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const lines = req.user
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
    .filter((l) => l !== "");
  return {
    ...(generate(schema) as Record<string, unknown>),
    requirements: lines.map((title, i) => ({
      id: `REQ-${String(i + 1).padStart(3, "0")}`,
      title,
      description: title,
      priority: priorityOf(title),
      estimatedComplexity: 3,
      category: "functional",
    })),
  };
}

const PHASE_NAMES = ["Foundation", "Core Features", "Polish"];

/** Phases in prompt order (foundation first), the requirements split evenly, one milestone closing each phase. */
function roadmapStructureAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const reqs = [...req.user.matchAll(/^\d+\. (\S+): (.+)$/gm)].map((m) => ({
    id: m[1] ?? "",
    title: m[2] ?? "",
  }));
  const totalWeeks = Number(/Total estimated timeline: (\d+) weeks/.exec(req.user)?.[1] ?? 6);
  const count = Math.min(PHASE_NAMES.length, Math.max(1, Math.ceil(reqs.length / 2)));
  const per = Math.ceil(reqs.length / count);
  const weeks = Math.max(1, Math.floor(totalWeeks / count));
  const phases = PHASE_NAMES.slice(0, count).map((name, i) => {
    const mine = reqs.slice(i * per, (i + 1) * per);
    return {
      id: `phase-${i + 1}`,
      name,
      description: `${name}: ${mine.map((r) => r.title).join("; ")}`,
      objectives: mine.map((r) => r.title),
      durationWeeks: weeks,
      requirementIds: mine.map((r) => r.id),
    };
  });
  return {
    ...(generate(schema) as Record<string, unknown>),
    phases,
    milestones: phases.map((p, i) => ({
      id: `milestone-${i + 1}`,
      title: `${p.name} complete`,
      description: `Everything in ${p.name} is delivered`,
      phaseId: p.id,
      weekNumber: (i + 1) * weeks,
      deliverables: p.objectives,
      dependencies: i === 0 ? [] : [`milestone-${i}`],
      confidence: 0.8,
    })),
    reasoning: "Foundation first, then core features, then polish; each phase ends in a milestone.",
  };
}

const addDays = (isoDate: string, days: number): string => {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/** The project roadmap: the items the prompt shows split over two milestones, plus an item the model made up. */
function roadmapPlanAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const items = [...req.user.matchAll(/^\[\w+\] (.+) \(ID: ([^)]+)\)/gm)].map((m) => ({
    title: m[1] ?? "",
    id: m[2] ?? "",
  }));
  const today = /today's date \((\d{4}-\d{2}-\d{2})\)/.exec(req.user)?.[1] ?? "2030-01-01";
  const half = Math.ceil(items.length / 2);
  const groups = [items.slice(0, half), items.slice(half)].filter((g) => g.length > 0);
  const phases = ["Foundation", "Delivery"].slice(0, Math.max(1, groups.length));
  return {
    ...(generate(schema) as Record<string, unknown>),
    roadmap: {
      phases: phases.map((name, i) => ({
        name,
        description: `${name} of the project`,
        duration: "2 weeks",
        milestones: [`${INVENTED_ROADMAP_MILESTONE} ${i + 1}`],
      })),
    },
    milestones: groups.map((group, i) => ({
      title: `${INVENTED_ROADMAP_MILESTONE} ${i + 1}`,
      description: `Delivers ${group.map((g) => g.title).join(", ")}`,
      dueDate: addDays(today, 14 * (i + 1)),
      issueIds: [...group.map((g) => g.id), ...(i === 0 ? [INVENTED_ITEM] : [])],
    })),
    sprints: groups.map((group, i) => ({
      title: `Sprint ${i + 1}`,
      description: `Sprint ${i + 1}`,
      startDate: addDays(today, 14 * i),
      endDate: addDays(today, 14 * (i + 1)),
      issueIds: group.map((g) => g.id),
    })),
  };
}

/** The first sentence of a text, the way a person skims it. */
const firstSentence = (text: string): string =>
  (/^[^.!?\n]+[.!?]?/.exec(text.trim())?.[0] ?? text).trim();

function enrichmentSectionsAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const title = /^Issue Title: (.+)$/m.exec(req.user)?.[1]?.trim() ?? "the issue";
  const body = (
    /Issue Description:\n([\s\S]*?)\n(?:\nProject Context:|\nAvailable repository labels:|\nInstructions:)/.exec(
      req.user
    )?.[1] ?? ""
  ).trim();
  const catalog = (/^Available repository labels: (.+)$/m.exec(req.user)?.[1] ?? "")
    .split(", ")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const label = labelFor(catalog, categoryOf(`${title} ${body}`));
  const problem = firstSentence(body === "(No description provided)" ? title : body);
  const section = (content: string, confidence: number) => ({ content, confidence });
  const criteria = `- [ ] ${title} is fixed or delivered\n- [ ] The change is covered by an automated test`;
  return {
    ...(generate(schema) as Record<string, unknown>),
    enrichedBody: `${body}\n\n## Problem\n${problem}\n\n## Acceptance criteria\n${criteria}`,
    sections: {
      problem: section(problem, 0.9),
      solution: section(`Address "${title}" in the code path the report names.`, 0.6),
      context: section(`Reported as: ${title}.`, 0.8),
      impact: section("Users of the affected flow are blocked until it is resolved.", 0.6),
      acceptanceCriteria: section(criteria, 0.8),
    },
    suggestedLabels: label ? [label] : [],
    overallConfidence: 0.85,
    reasoning: "Sections were written from the issue text.",
  };
}

/** AI dependency analysis: one candidate that shares a long word with the source title, and one the model made up. */
function relatedAnswer(req: ModelRequest, schema: JsonSchema): unknown {
  const title = /^Title: (.+)$/m.exec(req.user)?.[1] ?? "";
  const sourceWords = words(title);
  const candidates = [...req.user.matchAll(/^\d+\. ID: ([^,\s]+), #\d+: (.+)$/gm)].map((m) => ({
    id: m[1] ?? "",
    title: m[2] ?? "",
  }));
  const related = candidates.find((c) => [...words(c.title)].some((w) => sourceWords.has(w)));
  return {
    ...(generate(schema) as Record<string, unknown>),
    relationships: [
      ...(related
        ? [
            {
              targetIssueId: related.id,
              subType: "related_to",
              confidence: 0.6,
              reasoning: "Shares wording with the source title",
            },
          ]
        : []),
      {
        targetIssueId: INVENTED_RELATED,
        subType: "blocks",
        confidence: 0.9,
        reasoning: "An issue the model made up",
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Issue intelligence
// ---------------------------------------------------------------------------

function groundedIssueNumbers(user: string): number[] {
  return [...user.matchAll(/^#(\d+) \[/gm)].map((m) => Number(m[1]));
}

function enrichmentAnswer(req: ModelRequest): unknown {
  const text = issueText(req.user);
  const category = categoryOf(text);
  const label = labelFor(labelCatalog(req.user), category);
  const grounded = groundedIssueNumbers(req.user);
  return {
    suggestedLabels: [...(label ? [label] : []), INVENTED_LABEL],
    suggestedPriority: priorityOf(text),
    suggestedType: category === "task" ? "task" : category === "feature" ? "feature" : category,
    complexity: "moderate",
    estimatedEffort: "2-3 days",
    relatedIssues: [...(grounded[0] === undefined ? [] : [`#${grounded[0]}`]), INVENTED_ISSUE],
    milestone: INVENTED_MILESTONE,
    reasoning: `Classified as ${category} from the issue text.`,
  };
}

function triageAnswer(req: ModelRequest): unknown {
  const text = issueText(req.user);
  const category = categoryOf(text);
  const label = labelFor(labelCatalog(req.user), category);
  return {
    classification: {
      category,
      priority: priorityOf(text),
      severity: priorityOf(text) === "low" ? "minor" : "major",
      actionable: true,
    },
    actions: [
      ...(label ? [{ type: "label", description: `Classified as ${category}`, value: label }] : []),
      { type: "label", description: "A label that does not exist", value: INVENTED_LABEL },
    ],
    reasoning: `The text reads as ${category}.`,
  };
}

/**
 * Contextual references of a task (TaskContextGenerationService): one grounded entry per list, so the
 * answer is deterministic and schema-valid without the generic fallback.
 */
function contextReferencesAnswer(req: ModelRequest): unknown {
  const title = /^- Title: (.+)$/m.exec(req.user)?.[1]?.trim() ?? shortTopic(ideaOf(req.user));
  return {
    prdSections: [
      {
        section: "Overview",
        content: `The PRD section that motivates ${title}.`,
        relevance: "States the goal the task serves",
        importance: "high",
      },
    ],
    relatedFeatures: [
      {
        featureId: "feature-1",
        title: `Foundation for ${title}`,
        relationship: "depends_on",
        context: "Must exist before the task can be finished",
      },
    ],
    technicalSpecs: [
      {
        type: "architecture_doc",
        title: "Service architecture",
        description: `How ${title} fits the existing services`,
        relevantSections: ["Components"],
      },
    ],
    codeExamples: [
      {
        title: "Entry point",
        description: `Where ${title} is wired in`,
        language: "typescript",
        snippet: "export function run(): void {}",
        explanation: "The smallest shape of the change",
        source: "src/index.ts",
      },
    ],
    externalReferences: [
      {
        type: "documentation",
        title: "Project documentation",
        description: "Background reading for the task",
        url: "https://example.com/docs",
        relevance: "Explains the conventions the task follows",
      },
    ],
  };
}

function labelsAnswer(req: ModelRequest): unknown {
  const text = issueText(req.user);
  const category = categoryOf(text);
  const label = labelFor(labelCatalog(req.user), category);
  return {
    suggestions: [
      ...(label
        ? [
            {
              label,
              isExisting: true,
              confidence: 0.9,
              rationale: `Matches the ${category} wording`,
              matchedPatterns: [category],
            },
          ]
        : []),
      {
        // The model claims this one exists. The product checks the claim against the catalog.
        label: INVENTED_LABEL,
        isExisting: true,
        confidence: 0.85,
        rationale: "Looked plausible",
        matchedPatterns: [],
      },
    ],
    overallConfidence: 0.8,
    reasoning: "Chosen from the repository labels",
  };
}

// ---------------------------------------------------------------------------

function propsKey(schema: JsonSchema): string {
  return propertyNames(schema, schema).join(",");
}

export function answerFor(req: ModelRequest): ModelAnswer {
  const schema = req.schema;
  if (!schema) {
    const industry = /Industry Context: ([^\n]*)/.exec(req.user)?.[1]?.trim();
    const domain = industry && industry !== "not specified" ? ` for the ${industry} industry` : "";
    return {
      kind: "research-notes",
      text: `Market notes${domain}: ${shortTopic(ideaOf(req.user))}. Competitors compete on speed and auditability.`,
    };
  }

  const top = propertyNames(schema, schema);
  const has = (...names: string[]) => names.every((n) => top.includes(n));

  if (has("overview", "features", "technicalRequirements")) {
    return {
      kind: req.user.includes("Current PRD:") ? "prd-revise" : "prd",
      value: prdAnswer(req, schema),
    };
  }
  if (has("elements")) {
    const item = itemsOf(schema, schema, "elements");
    const itemProps = propertyNames(item, schema);
    if (item && itemProps.includes("acceptanceCriteria") && itemProps.includes("estimatedHours")) {
      return { kind: "tasks", value: tasksAnswer(req, schema, item) };
    }
  }
  if (has("items", "tradeoffs")) return { kind: "business-value", value: businessValueAnswer(req) };
  if (has("overallRisk", "riskScore")) return { kind: "risk", value: riskAnswer(req, schema) };
  if (has("analysis", "recommendation", "estimatedEffort", "dependencies")) {
    return { kind: "feature-analysis", value: featureAnalysisAnswer(req, schema) };
  }
  if (has("complexity", "estimatedHours", "riskFactors")) {
    return { kind: "complexity", value: complexityAnswer(req, schema) };
  }
  if (top.length === 1 && has("subtasks")) {
    return { kind: "subtasks", value: subtasksAnswer(req, schema) };
  }
  if (top.length === 1 && has("requirements")) {
    return { kind: "requirements", value: requirementsAnswer(req, schema) };
  }
  if (has("phases", "milestones", "reasoning")) {
    return { kind: "roadmap-structure", value: roadmapStructureAnswer(req, schema) };
  }
  if (has("roadmap", "milestones", "sprints")) {
    return { kind: "roadmap-plan", value: roadmapPlanAnswer(req, schema) };
  }
  if (has("enrichedBody", "sections")) {
    return { kind: "enrichment-sections", value: enrichmentSectionsAnswer(req, schema) };
  }
  if (top.length === 1 && has("relationships")) {
    return { kind: "related", value: relatedAnswer(req, schema) };
  }
  if (has("suggestedLabels", "suggestedType")) {
    return { kind: "enrichment", value: enrichmentAnswer(req) };
  }
  if (has("classification", "actions")) return { kind: "triage", value: triageAnswer(req) };
  if (has("suggestions", "overallConfidence")) return { kind: "labels", value: labelsAnswer(req) };
  if (
    has("prdSections", "relatedFeatures", "technicalSpecs", "codeExamples", "externalReferences")
  ) {
    return { kind: "context-references", value: contextReferencesAnswer(req) };
  }
  return { kind: `generic(${propsKey(schema)})`, value: generate(schema) };
}
