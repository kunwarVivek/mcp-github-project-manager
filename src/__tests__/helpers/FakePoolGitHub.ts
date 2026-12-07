import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { asFactory } from "./mockTypes";

export interface FakePoolIssue {
  number: number;
  nodeId: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  comments: Array<{ body: string; createdAt: string }>;
  updatedAt: string;
  inProject: boolean;
  claimedBy?: string;
  agentStatus?: string;
}

/**
 * An in-memory GitHub as the A2A task pool sees it: issues, their comments and the
 * `agent_*` fields of their item on one project. Implements only the boundary the
 * pool touches (`graphql` + `issues.create/update/createComment`), answering by
 * what the query asks for. Tests drive "agents" through `claim` / `reject` / ...
 */
export class FakePoolGitHub {
  readonly owner = "acme";
  readonly repo = "platform";
  readonly projectId = "PVT_pool";
  readonly issues: FakePoolIssue[] = [];
  /** Make the "add to project" mutation fail. */
  failAddToProject = false;
  /** Runs once, right after the next issue update that closes an issue (simulates a racing agent). */
  afterClose?: (issue: FakePoolIssue) => void;
  graphqlCalls = 0;
  private clock = Date.parse("2026-12-01T10:00:00Z");

  readonly factory: GitHubRepositoryFactory = asFactory({
    getConfig: () => ({ owner: this.owner, repo: this.repo }),
    getOctokit: () => ({
      rest: {
        issues: {
          create: async (p: { title: string; body: string }) => {
            const issue = this.add(p.title, p.body);
            issue.inProject = false;
            return {
              data: {
                number: issue.number,
                node_id: issue.nodeId,
                title: issue.title,
                html_url: this.url(issue.number),
                updated_at: issue.updatedAt,
              },
            };
          },
          update: async (p: { issue_number: number; state: string; state_reason?: string }) => {
            const issue = this.get(p.issue_number);
            issue.state = p.state === "closed" ? "CLOSED" : "OPEN";
            issue.stateReason =
              p.state === "closed" ? (p.state_reason ?? "completed").toUpperCase() : "REOPENED";
            this.touch(issue);
            if (issue.state === "CLOSED" && this.afterClose) {
              const hook = this.afterClose;
              this.afterClose = undefined;
              hook(issue);
            }
            return { data: {} };
          },
          createComment: async (p: { issue_number: number; body: string }) => {
            this.comment(this.get(p.issue_number), p.body);
            return { data: {} };
          },
        },
      },
    }),
    graphql: async (query: string, vars: Record<string, unknown>) => {
      this.graphqlCalls++;
      return this.answer(query, vars);
    },
  });

  url(number: number): string {
    return `https://github.com/${this.owner}/${this.repo}/issues/${number}`;
  }

  /** An issue already on the pool board, as a human or another tool would have queued it. */
  seed(title: string, body = ""): FakePoolIssue {
    const issue = this.add(title, body);
    issue.inProject = true;
    return issue;
  }

  get(number: number): FakePoolIssue {
    const issue = this.issues.find((i) => i.number === number);
    if (!issue) throw new Error(`no issue #${number}`);
    return issue;
  }

  /** An agent claims the task (what `checkout_task` writes to the board). */
  claim(number: number, agentId: string): void {
    const issue = this.get(number);
    issue.claimedBy = agentId;
    issue.agentStatus = "in_progress";
    this.touch(issue);
  }

  /** `submit_for_review`: the claim is cleared and the board says `review`. */
  submitForReview(number: number): void {
    const issue = this.get(number);
    issue.claimedBy = undefined;
    issue.agentStatus = "review";
    this.touch(issue);
  }

  /** `reject_task`: the feedback goes on the issue and the item returns to the pool. */
  reject(number: number, feedback: string): void {
    const issue = this.get(number);
    issue.claimedBy = undefined;
    issue.agentStatus = "unclaimed";
    this.comment(
      issue,
      `## Agent Work Rejected\n\n**Reviewer:** Rita (\`rev-1\`)\n**Feedback:** ${feedback}\n**Rejected at:** 2026-12-01T11:00:00Z`
    );
  }

  /** `complete_task` with a PR: issue closed, board `completed`, a completion comment. */
  complete(number: number, prNumber: number): void {
    const issue = this.get(number);
    issue.claimedBy = undefined;
    issue.agentStatus = "completed";
    issue.state = "CLOSED";
    issue.stateReason = "COMPLETED";
    this.comment(
      issue,
      `## Agent Work Completed\n\n**Agent:** Wes (\`w-1\`)\n**Summary:** done\n**Pull Request:** #${prNumber}\n**Completed at:** 2026-12-01T12:00:00Z`
    );
  }

  private add(title: string, body: string): FakePoolIssue {
    const number = this.issues.length + 1;
    const issue: FakePoolIssue = {
      number,
      nodeId: `I_${number}`,
      title,
      body,
      state: "OPEN",
      stateReason: null,
      comments: [],
      updatedAt: this.stamp(),
      inProject: false,
    };
    this.issues.push(issue);
    return issue;
  }

  private stamp(): string {
    this.clock += 60_000;
    return new Date(this.clock).toISOString();
  }

  private touch(issue: FakePoolIssue): void {
    issue.updatedAt = this.stamp();
  }

  private comment(issue: FakePoolIssue, body: string): void {
    issue.comments.push({ body, createdAt: this.stamp() });
    this.touch(issue);
  }

  private issueNode(issue: FakePoolIssue) {
    return {
      id: issue.nodeId,
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      stateReason: issue.stateReason,
      url: this.url(issue.number),
      updatedAt: issue.updatedAt,
      repository: { nameWithOwner: `${this.owner}/${this.repo}` },
      comments: { nodes: issue.comments },
    };
  }

  private fieldValues(issue: FakePoolIssue) {
    const nodes: unknown[] = [];
    if (issue.claimedBy) nodes.push({ field: { name: "agent_claimed_by" }, text: issue.claimedBy });
    if (issue.agentStatus) nodes.push({ field: { name: "agent_status" }, name: issue.agentStatus });
    return { nodes };
  }

  private answer(query: string, vars: Record<string, unknown>): unknown {
    if (query.includes("addProjectV2ItemById")) {
      if (this.failAddToProject) throw new Error("Resource not accessible by integration");
      const issue = this.issues.find((i) => i.nodeId === vars.contentId);
      if (!issue) throw new Error("unknown content");
      issue.inProject = true;
      return { addProjectV2ItemById: { item: { id: `PVTI_${issue.number}` } } };
    }
    if (query.includes("issue(number:")) {
      const issue = this.issues.find((i) => i.number === vars.number);
      if (!issue) return { repository: { issue: null } };
      return {
        repository: {
          issue: {
            ...this.issueNode(issue),
            projectItems: {
              nodes: issue.inProject
                ? [{ project: { id: this.projectId }, fieldValues: this.fieldValues(issue) }]
                : [],
            },
          },
        },
      };
    }
    if (query.includes("items(first:")) {
      const board = this.issues.filter((i) => i.inProject);
      const start = vars.after ? Number(vars.after) : 0;
      const first = Number(vars.first);
      const page = board.slice(start, start + first);
      const end = start + page.length;
      return {
        node: {
          items: {
            totalCount: board.length,
            nodes: page.map((issue) => ({
              isArchived: false,
              content: this.issueNode(issue),
              fieldValues: this.fieldValues(issue),
            })),
            pageInfo: { hasNextPage: end < board.length, endCursor: String(end) },
          },
        },
      };
    }
    throw new Error(`FakePoolGitHub: unhandled query ${query.slice(0, 60)}`);
  }
}
