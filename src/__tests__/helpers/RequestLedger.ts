import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { FakeGitHub } from "./FakeGitHub";

/** One GitHub request as the ledger saw it; times are on the clock the test runs (fake timers). */
export interface RecordedRequest {
  /** What the request is: `GET claims.json`, `pool`, `pool after:item-100`, `pool filtered`, `commit`, `board write`, ... */
  label: string;
  sentAt: number;
  answeredAt: number;
}

/**
 * Counts and times every GitHub request a service sends through a factory built over
 * {@link FakeGitHub} and {@link BoardFake}: the registry reads (`GET <file>` by branch, `GET head`
 * for the branch head with its files in one request), the pool pages, the registry commit, the
 * board reads and writes and the comments.
 *
 * Each request takes `latencyMs(label)` on the fake clock before the fake answers, so a test run
 * under `vi.useFakeTimers()` measures the CRITICAL PATH of a call: requests sent together overlap,
 * a request sent after another's answer starts later. That is what a worker waits for live, where
 * the request count alone says nothing (a claim's pool pages are sequential, its registry reads
 * are not).
 */
export class RequestLedger {
  readonly requests: RecordedRequest[] = [];
  private readonly failures: Array<{ label: string; error: Error }> = [];

  constructor(private readonly latencyMs: (label: string) => number = () => 0) {}

  /** `factory` with every request it makes recorded here. */
  observe(factory: GitHubRepositoryFactory): GitHubRepositoryFactory {
    const octokit = factory.getOctokit();
    const rest = octokit.rest;
    const observed = {
      ...rest,
      repos: {
        ...rest.repos,
        getContent: (params: NonNullable<Parameters<typeof rest.repos.getContent>[0]>) =>
          this.record(
            `GET ${params.path}${params.ref === AGENT_REGISTRY_BRANCH ? "" : " at commit"}`,
            () => rest.repos.getContent(params)
          ),
      },
      git: {
        ...rest.git,
        getRef: (params: Parameters<typeof rest.git.getRef>[0]) =>
          this.record("GET ref", () => rest.git.getRef(params)),
      },
      issues: {
        ...rest.issues,
        listComments: (params: Parameters<typeof rest.issues.listComments>[0]) =>
          this.record("GET comments", () => rest.issues.listComments(params)),
        createComment: (params: Parameters<typeof rest.issues.createComment>[0]) =>
          this.record("POST comment", () => rest.issues.createComment(params)),
      },
    };
    return {
      ...factory,
      getOctokit: () => ({ ...octokit, rest: observed }),
      graphql: (query: string, vars: Record<string, unknown> = {}) =>
        this.record(graphqlLabel(query, vars), () => factory.graphql(query, vars)),
    } as unknown as GitHubRepositoryFactory;
  }

  /** Make the next request labelled `label` fail with `error` once it is answered. */
  failNext(label: string, error: Error): void {
    this.failures.push({ label, error });
  }

  /** Forget what was recorded: a measured section starts here. */
  clear(): void {
    this.requests.length = 0;
  }

  /** The labels of the requests sent, in the order they were sent. */
  sent(): string[] {
    return this.requests.map((request) => request.label);
  }

  /** The requests labelled `label`, in the order they were sent. */
  all(label: string): RecordedRequest[] {
    return this.requests.filter((request) => request.label === label);
  }

  /** The one request labelled `label`. */
  one(label: string): RecordedRequest {
    const [request, ...others] = this.all(label);
    if (!request || others.length > 0) {
      throw new Error(`expected one "${label}" request, saw: ${this.sent().join(", ")}`);
    }
    return request;
  }

  private async record<T>(label: string, run: () => Promise<T>): Promise<T> {
    const request: RecordedRequest = { label, sentAt: Date.now(), answeredAt: Number.NaN };
    this.requests.push(request);
    await new Promise<void>((resolve) => setTimeout(resolve, this.latencyMs(label)));
    request.answeredAt = Date.now();
    const index = this.failures.findIndex((failure) => failure.label === label);
    const failure = this.failures[index];
    if (failure) {
      this.failures.splice(index, 1);
      throw failure.error;
    }
    return run();
  }
}

/** Names a GraphQL document the way {@link BoardFake} routes it. */
function graphqlLabel(query: string, vars: Record<string, unknown>): string {
  if (FakeGitHub.isCommitOnBranch(query)) return "commit";
  if (FakeGitHub.isHeadRead(query)) return "GET head";
  if (/items\(first: \d+/.test(query)) {
    // A page read through GitHub's project filter is a different request from one of the whole board.
    const read = typeof vars.filter === "string" ? "pool filtered" : "pool";
    return typeof vars.cursor === "string" ? `${read} ${vars.cursor}` : read;
  }
  if (/(update|clear)ProjectV2ItemFieldValue/.test(query)) return "board write";
  if (typeof vars.number === "number") return "board read";
  if (typeof vars.itemId === "string") return "item read";
  if (vars.projectId) return "fields";
  return "graphql";
}
