import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { InsightRole, InsightSeverity } from "../../domain/insights/types";
import { InputSanitizer } from "../../services/utils/InputSanitizer";
import type { ToolPreset } from "../tools/compound/tool-presets";
import { agentWorkTool } from "../tools/compound/tools/agent_work/schema";
import { insightsTool } from "../tools/compound/tools/insights/schema";

/**
 * Reusable MCP prompt templates.
 *
 * Every prompt here is a self-contained template: it formats its arguments
 * into an AI-ready message sequence and returns it. None call the GitHub API
 * or any service — that's the executor tools' job (see
 * `infrastructure/tools/`). All user-supplied text is run through
 * {@link InputSanitizer} before being interpolated into prompt text, exactly
 * as the AI-facing services under `services/` already do.
 *
 * `PromptMessage.role` is constrained by the MCP protocol to `"user" |
 * "assistant"` — there is no wire-level "system" role. Prompts that need a
 * system-style framing message send it as a leading `user` message
 * (instructions/criteria), followed by a second `user` message carrying the
 * actual data to act on.
 */

/** Formats an optional field for display, sanitizing it when present. */
function describeOptional(value: string | undefined, sanitize: (v: string) => string): string {
  if (!value) return "(none provided)";
  const sanitized = sanitize(value);
  return sanitized || "(none provided)";
}

function registerReviewPrd(server: McpServer): void {
  server.registerPrompt(
    "review-prd",
    {
      title: "Review PRD",
      description:
        "Ask the AI to review a Product Requirements Document for clarity, completeness, and quality.",
      argsSchema: z.object({
        prdContent: z.string().describe("The full text of the PRD to review."),
      }),
    },
    ({ prdContent }) => {
      const sanitizedPrd = InputSanitizer.sanitizePRDContent(prdContent);
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "You are a senior product manager reviewing a Product Requirements Document (PRD)",
                "before it moves into planning. Evaluate it against these criteria, scoring each 1-5",
                "with a one-line justification:",
                "",
                "1. Clarity — is the problem statement and goal unambiguous?",
                "2. Completeness — are user stories, acceptance criteria, and success metrics present?",
                "3. Feasibility — is the scope realistic and are constraints well understood?",
                "4. Testability — can every requirement be verified objectively?",
                "5. Risks & dependencies — are they identified along with mitigations?",
                "6. Scope boundaries — is what's explicitly out of scope stated?",
                "",
                "After scoring, list concrete, actionable revisions ordered by priority, then close",
                "with an overall verdict of Ready, Needs Revisions, or Not Ready.",
              ].join("\n"),
            },
          },
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Here is the PRD to review:\n\n${sanitizedPrd}`,
            },
          },
        ],
      };
    }
  );
}

function registerExplainTaskComplexity(server: McpServer): void {
  server.registerPrompt(
    "explain-task-complexity",
    {
      title: "Explain Task Complexity",
      description: "Ask the AI to analyze and explain the complexity of a task.",
      argsSchema: z.object({
        taskTitle: z.string().describe("The task's title."),
        taskDescription: z.string().optional().describe("The task's description, if available."),
      }),
    },
    ({ taskTitle, taskDescription }) => {
      const sanitizedTitle = InputSanitizer.sanitizeTaskContent(taskTitle);
      const sanitizedDescription = describeOptional(taskDescription, (v) =>
        InputSanitizer.sanitizeTaskContent(v)
      );
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "You are a technical lead assessing the complexity of an engineering task. Consider:",
                "scope and size, technical difficulty and unknowns, dependencies on other work,",
                "required skills/expertise, risk of scope creep, and testing burden.",
                "",
                "Respond with: a complexity rating (Trivial / Small / Medium / Large / X-Large, plus a",
                "1-13 Fibonacci story-point estimate), a short rationale, the key risks, and — if the",
                "task looks oversized — concrete suggestions for splitting it into smaller tasks.",
              ].join("\n"),
            },
          },
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Task: ${sanitizedTitle}\n\nDescription:\n${sanitizedDescription}`,
            },
          },
        ],
      };
    }
  );
}

function registerSuggestIssueLabels(server: McpServer): void {
  server.registerPrompt(
    "suggest-issue-labels",
    {
      title: "Suggest Issue Labels",
      description: "Ask the AI to suggest appropriate labels for a GitHub issue.",
      argsSchema: z.object({
        issueTitle: z.string().describe("The issue's title."),
        issueDescription: z
          .string()
          .optional()
          .describe("The issue's description/body, if available."),
      }),
    },
    ({ issueTitle, issueDescription }) => {
      const sanitizedTitle = InputSanitizer.sanitizeIssueContent(issueTitle);
      const sanitizedDescription = describeOptional(issueDescription, (v) =>
        InputSanitizer.sanitizeIssueContent(v)
      );
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "You are triaging a new GitHub issue and must suggest labels for it. Consider standard",
                "categories: type (bug / feature / enhancement / documentation / question / chore),",
                "priority (critical / high / medium / low), size/effort, and area or component if it can",
                "be inferred from the content.",
                "",
                "Return a prioritized list of suggested labels, each with a one-line justification, and",
                "flag any suggestion you are not confident about.",
              ].join("\n"),
            },
          },
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Issue title: ${sanitizedTitle}\n\nIssue description:\n${sanitizedDescription}`,
            },
          },
        ],
      };
    }
  );
}

function registerAnalyzeSprintRisk(server: McpServer): void {
  server.registerPrompt(
    "analyze-sprint-risk",
    {
      title: "Analyze Sprint Risk",
      description: "Ask the AI to assess the risk profile of an upcoming sprint.",
      argsSchema: z.object({
        sprintGoals: z.string().describe("The sprint's goals, as free text."),
        issueCount: z.coerce
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Number of issues planned for the sprint, if known."),
        teamSize: z.coerce
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Number of engineers available for the sprint, if known."),
      }),
    },
    ({ sprintGoals, issueCount, teamSize }) => {
      const sanitizedGoals = InputSanitizer.sanitizeText(
        sprintGoals,
        InputSanitizer.MAX_ISSUE_CONTENT_LENGTH
      );
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "You are a scrum master assessing sprint risk before the team commits. Analyze: scope",
                "risk (are the goals clear and well bounded?), capacity risk (planned load versus team",
                "size), dependency risk (external blockers, cross-team work), and unknowns.",
                "",
                "Rate each category Low / Medium / High, give an overall risk rating, and recommend 3-5",
                "concrete mitigations the team can apply before or during the sprint.",
              ].join("\n"),
            },
          },
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Sprint goals:\n${sanitizedGoals}`,
                `Planned issue count: ${issueCount !== undefined ? issueCount : "not provided"}`,
                `Team size: ${teamSize !== undefined ? teamSize : "not provided"}`,
              ].join("\n\n"),
            },
          },
        ],
      };
    }
  );
}

function registerGenerateReleaseNotes(server: McpServer): void {
  server.registerPrompt(
    "generate-release-notes",
    {
      title: "Generate Release Notes",
      description: "Ask the AI to draft user-facing release notes from milestone information.",
      argsSchema: z.object({
        milestone: z
          .string()
          .describe("Milestone title/description and the issues or PRs it covers, as free text."),
        includeMetrics: z
          .enum(["true", "false"])
          .optional()
          .describe("Whether to include a metrics/highlights section. Defaults to false."),
      }),
    },
    ({ milestone, includeMetrics }) => {
      const sanitizedMilestone = InputSanitizer.sanitizeText(
        milestone,
        InputSanitizer.MAX_ISSUE_CONTENT_LENGTH
      );
      const wantsMetrics = includeMetrics === "true";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "You are writing user-facing release notes from the milestone information provided.",
                "Organize the notes into sections: New Features, Improvements, Bug Fixes, and Breaking",
                "Changes — omit any section with nothing to report. Use concise, user-facing language",
                "(not internal jargon), and preserve issue/PR references (e.g. #123) that appear in the",
                "source material.",
                wantsMetrics
                  ? "Finish with a 'Highlights' section summarizing scope using only numbers present in" +
                    " the source material — never fabricate metrics that aren't given."
                  : "Do not add a metrics section.",
              ].join("\n"),
            },
          },
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Milestone information:\n\n${sanitizedMilestone}`,
            },
          },
        ],
      };
    }
  );
}

function registerTriageIssue(server: McpServer): void {
  server.registerPrompt(
    "triage-issue",
    {
      title: "Triage Issue",
      description: "Ask the AI to perform first-pass triage on a new GitHub issue.",
      argsSchema: z.object({
        issueTitle: z.string().describe("The issue's title."),
        issueDescription: z
          .string()
          .optional()
          .describe("The issue's description/body, if available."),
        existingLabels: z
          .string()
          .optional()
          .describe(
            "Comma-separated list of labels already available in the repository, if known."
          ),
      }),
    },
    ({ issueTitle, issueDescription, existingLabels }) => {
      const sanitizedTitle = InputSanitizer.sanitizeIssueContent(issueTitle);
      const sanitizedDescription = describeOptional(issueDescription, (v) =>
        InputSanitizer.sanitizeIssueContent(v)
      );
      const sanitizedLabels = existingLabels
        ? existingLabels
            .split(",")
            .map((label) => InputSanitizer.sanitizeText(label.trim()))
            .filter((label) => label.length > 0)
            .join(", ")
        : "";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "You are performing first-pass triage on a new GitHub issue. Classify: issue type",
                "(bug / feature / question / documentation / chore), priority, and whether it looks like",
                "a duplicate of or related to existing work. Note any information that is missing before",
                "the issue can be actioned.",
                "",
                "Recommend labels: reuse an existing label whenever it fits, and only propose a new one",
                "when nothing existing applies — mark those clearly as 'new'.",
              ].join("\n"),
            },
          },
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Issue title: ${sanitizedTitle}`,
                `Issue description:\n${sanitizedDescription}`,
                `Existing repository labels: ${sanitizedLabels || "(none provided)"}`,
              ].join("\n\n"),
            },
          },
        ],
      };
    }
  );
}

/** `projectId` argument of the role prompts: a GitHub Project node id, never free text. */
const rolePromptArgs = z.object({
  projectId: z
    .string()
    .regex(/^[\w-]+$/, "must be a GitHub Project node id")
    .optional()
    .describe("GitHub Project node id; omit to use the server's PROJECT_ID."),
  agentId: z
    .string()
    .regex(/^[\w.:-]+$/, "must be a registered agent id")
    .optional()
    .describe("Your registered agent id (used by worker_loop and review_queue)."),
});

/** Shown in a step when the caller did not pass its agent id. */
const AGENT_ID_PLACEHOLDER = "<your agent id>";

/** An `agent_work` call, validated against the tool's schema now, written as a step would send it. */
function agentWorkCall(input: Record<string, unknown> & { action: string }): string {
  agentWorkTool.schema.parse(input);
  return `agent_work ${JSON.stringify(input)}`;
}

/**
 * An `insights list` call for `role`, validated against the tool's schema now so a
 * prompt can never tell an agent to send a call the server would reject.
 */
function insightsListCall(
  role: InsightRole,
  projectId: string | undefined,
  minSeverity?: InsightSeverity,
  agentId?: string
): string {
  const input = {
    action: "list" as const,
    role,
    ...(minSeverity ? { minSeverity } : {}),
    ...(projectId ? { projectId } : {}),
    ...(agentId ? { agentId } : {}),
  };
  insightsTool.schema.parse(input);
  return `insights ${JSON.stringify(input)}`;
}

/** The `projectId` a step names when the prompt was given one; empty otherwise (the server's PROJECT_ID applies). */
function projectNote(projectId: string | undefined): string {
  return projectId ? ` with projectId \`${projectId}\`` : "";
}

export interface RolePrompt {
  name: string;
  /** The role preset whose tools the steps may name: a connection with that preset lists nothing else. */
  preset: Exclude<ToolPreset, "all">;
  title: string;
  description: string;
  /** The numbered steps; each names the exact tool call. */
  steps: (projectId: string | undefined, agentId: string | undefined) => string[];
}

export const ROLE_PROMPTS: readonly RolePrompt[] = [
  {
    name: "pm_standup",
    preset: "pm",
    title: "PM standup",
    description:
      "Prepare a standup: what needs the PM's attention, sprint state, and what shipped.",
    steps: (projectId) => [
      `Call ${insightsListCall("pm", projectId)} and read every item: each carries evidence and ready-to-send next calls.`,
      `Call \`manage_sprints.get_current\` for the running sprint and \`analytics.project_summary\` for the project totals${projectNote(projectId)}.`,
      "Write the standup: blocked or at-risk work first (from the insights), then sprint progress, then what changed since yesterday. Name each issue by number.",
      `Acknowledge an insight you have handled with \`insights.ack\` as the pm role (${JSON.stringify({ action: "ack", role: "pm", insightId: "<id from the list>" })}); it stays visible to the other roles. Never ack one you have not acted on.`,
    ],
  },
  {
    name: "sprint_planning",
    preset: "pm",
    title: "Sprint planning",
    description: "Plan the next sprint from capacity, backlog priority and current delivery risk.",
    steps: (projectId) => [
      `Call ${insightsListCall("em", projectId)} to see delivery and flow risks before committing scope.`,
      "Call `ai_plan.calculate_capacity` for the team's capacity and `ai_plan.prioritize_backlog` for the ranked backlog.",
      "Call `ai_plan.suggest_composition` to propose the sprint; check it against the capacity and the risks above.",
      "Present the proposed scope, what was left out and why. Create the sprint with `manage_sprints.create` and add the issues with `manage_sprints.add_issues` only after the user approves.",
    ],
  },
  {
    name: "exec_status",
    preset: "exec",
    title: "Executive status",
    description: "A short executive status: delivery risk, milestones and fleet health.",
    steps: (projectId) => [
      `Call ${insightsListCall("exec", projectId, "high")} for the high and critical items only.`,
      `Call \`analytics.project_summary\`${projectNote(projectId)} and \`manage_milestones.get_overdue\` and \`manage_milestones.get_upcoming\`.`,
      "Write at most ten lines: overall status (on track, at risk, off track), the top risks with a date or number each, and the decision you need from the reader, if any.",
    ],
  },
  {
    name: "fleet_triage",
    preset: "orchestrator",
    title: "Fleet triage",
    description:
      "Triage the agent fleet: stale agents, stuck claims, exhausted budgets, unowned work.",
    steps: (projectId) => [
      `Call ${insightsListCall("orchestrator", projectId)} and handle the items in order.`,
      "Call `agent_manage.get_swarm_status` to see every agent's state, claim and budget.",
      "For a stale agent holding a claim, call `agent_manage.reclaim_stale`; for unowned ready work, `agent_manage.smart_assign`. Read the result of each call before the next.",
      "Report what you changed, and what still needs a human (an exhausted budget, a repeated rejection).",
    ],
  },
  {
    name: "review_queue",
    preset: "reviewer",
    title: "Review queue",
    description:
      "Work through the review queue: validate each submitted work product, then approve or reject.",
    steps: (projectId, agentId) => [
      `Call ${insightsListCall("reviewer", projectId)} to see work waiting for review (review_pending), reviews past the SLA (review_queue_aging), stale pull requests (pr_stale), failing CI (pr_ci_red) and failing work products (work_product_failing).`,
      `Take the next task with ${agentWorkCall({ action: "checkout_task", agentId: agentId ?? AGENT_ID_PLACEHOLDER, ...(projectId ? { projectId } : {}), reviewQueue: true })} and read its pull request with \`manage_prs.get\` and its reviews with \`manage_prs.list_reviews\`.`,
      `Call ${agentWorkCall({ action: "validate_work_product", taskId: "42" })}, then ${agentWorkCall({ action: "approve_task", reviewerId: agentId ?? AGENT_ID_PLACEHOLDER, taskId: "42" })} or reject_task with feedback the author can act on (replace 42 with the task number). You cannot approve work you submitted yourself.`,
      "Finish with the list of tasks you approved, rejected, and left waiting on something.",
    ],
  },
];

export const WORKER_LOOP_PROMPT: RolePrompt = {
  name: "worker_loop",
  preset: "worker",
  title: "Worker loop",
  description:
    "Run one pass of the worker loop: see your state, take or continue a task, heartbeat, submit for review.",
  steps: (projectId, agentId) => {
    const me = agentId ?? AGENT_ID_PLACEHOLDER;
    return [
      `Call \`agent_work.get_my_state\`: ${agentWorkCall({ action: "get_my_state", agentId: me })}. It shows the task you hold, your budget, whether your heartbeat is stale and any rework feedback, with the obvious next call.`,
      `If you hold no task, call \`agent_work.checkout_task\`: ${agentWorkCall({ action: "checkout_task", agentId: me, ...(projectId ? { projectId } : {}) })}. Read the issue, its acceptance criteria and any rework feedback before you start.`,
      `While you work, send \`agent_work.heartbeat\`: ${agentWorkCall({ action: "heartbeat", agentId: me, status: "working", progress: 50, progressSummary: "<what is done so far>" })} more often than the stale window, or your claim is reclaimed. Use status blocked with blockerDescription when you cannot continue.`,
      `When the work is done and its pull request links the issue, call \`agent_work.submit_for_review\`: ${agentWorkCall({ action: "submit_for_review", agentId: me, taskId: "42", summary: "<what changed and how it was tested>" })} (replace 42 with your task number). Then wait for the verdict; do not complete the task yourself.`,
      `Call ${insightsListCall("worker", projectId, undefined, me)} to see problems that concern you: your pull requests with failing CI or idle for days, your work products that will bounce, and your token budget running low.`,
    ];
  },
};

function registerRolePrompts(server: McpServer): void {
  for (const prompt of [...ROLE_PROMPTS, WORKER_LOOP_PROMPT]) {
    server.registerPrompt(
      prompt.name,
      { title: prompt.title, description: prompt.description, argsSchema: rolePromptArgs },
      ({ projectId, agentId }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `${prompt.title}. Do these steps in order; call each tool exactly as written.`,
                "",
                ...prompt.steps(projectId, agentId).map((step, index) => `${index + 1}. ${step}`),
              ].join("\n"),
            },
          },
        ],
      })
    );
  }
}

/** Registers all reusable prompt templates on the given server. */
export function registerPrompts(server: McpServer): void {
  registerRolePrompts(server);
  registerReviewPrd(server);
  registerExplainTaskComplexity(server);
  registerSuggestIssueLabels(server);
  registerAnalyzeSprintRisk(server);
  registerGenerateReleaseNotes(server);
  registerTriageIssue(server);
}
