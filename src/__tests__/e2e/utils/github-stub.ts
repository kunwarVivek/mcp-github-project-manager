import nock from "nock";
import { synthesizeGraphQL } from "./graphql-synth";

/**
 * One REST entity that carries the fields every GitHub resource the tools map has (issue, PR,
 * label, release, workflow run, comment, review), so a mapper that is handed "a thing" builds
 * a well-formed entity instead of one full of `undefined`.
 */
export function genericRestEntity() {
  const stamp = "2026-01-01T00:00:00Z";
  const user = {
    login: "test-owner",
    id: 1,
    type: "User",
    html_url: "https://github.com/test-owner",
  };
  const ref = {
    ref: "main",
    sha: "0000000000000000000000000000000000000000",
    label: "o:main",
    user,
  };
  return {
    id: 1,
    node_id: "N_1",
    number: 1,
    name: "x",
    title: "x",
    body: "x",
    description: "x",
    color: "ededed",
    default: false,
    state: "open",
    status: "completed",
    conclusion: "success",
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    locked: false,
    prerelease: false,
    tag_name: "v1",
    target_commitish: "main",
    workflow_id: 1,
    run_number: 1,
    run_attempt: 1,
    event: "push",
    head_branch: "main",
    head_sha: ref.sha,
    path: ".github/workflows/x.yml",
    protected: false,
    url: "https://api.github.com/repos/test-owner/test-repo/x/1",
    html_url: "https://github.com/test-owner/test-repo/x/1",
    user,
    author: user,
    assignee: null,
    assignees: [],
    labels: [],
    milestone: null,
    requested_reviewers: [],
    head: ref,
    base: ref,
    created_at: stamp,
    updated_at: stamp,
    closed_at: null,
    merged_at: null,
    published_at: stamp,
    submitted_at: stamp,
    commit: { sha: ref.sha },
    assets: [],
    comments: 0,
    additions: 0,
    deletions: 0,
    changed_files: 0,
  };
}

/** A path that names one resource (id, `latest`, `protection`) rather than a collection. */
const NAMES_ONE_RESOURCE = /\/(\d+|latest|protection)$/;

const FAKE_SHA = "1111111111111111111111111111111111111111";

type Reply = [status: number, body?: unknown];

/** Files written through the contents API, so a read after a write sees it (registry, policy, state). */
const contents = new Map<string, { sha: string; text: string }>();
let writes = 0;

function fileBody(path: string, file: { sha: string; text: string }) {
  return {
    type: "file",
    name: path.split("/").pop(),
    path,
    sha: file.sha,
    size: file.text.length,
    encoding: "base64",
    content: Buffer.from(file.text, "utf8").toString("base64"),
  };
}

/** An in-memory git object store: enough for the branch bootstrap and atomic registry commits. */
const blobs = new Map<string, string>();
const trees = new Map<string, Map<string, string>>();
const commits = new Map<string, string>();
const refs = new Set<string>();
let objects = 0;

function newSha(): string {
  return (++objects).toString(16).padStart(40, "3");
}

/** Writes the files of a commit's tree to the contents store (the branch tip becomes readable). */
function materialise(commitSha: string): void {
  const files = trees.get(commits.get(commitSha) ?? "");
  for (const [path, blobSha] of files ?? []) {
    contents.set(path, { sha: blobSha, text: blobs.get(blobSha) ?? "" });
  }
}

/** The request-body fields the git routes read (all optional: the body is whatever the client sent). */
interface GitBody {
  content?: string;
  encoding?: string;
  base_tree?: string;
  tree?: string | Array<{ path: string; sha: string }>;
  ref?: string;
  sha?: string;
}

function gitRoute(method: string, path: string, body: unknown): Reply | undefined {
  const b = (body ?? {}) as GitBody;
  const text = b.content ?? "";
  const treeSha = typeof b.tree === "string" ? b.tree : "";
  const entriesIn = Array.isArray(b.tree) ? b.tree : [];
  const ref0 = b.ref ?? "";
  const sha0 = b.sha ?? "";
  if (method === "POST" && /\/git\/blobs$/.test(path)) {
    const sha = newSha();
    blobs.set(sha, b.encoding === "base64" ? Buffer.from(text, "base64").toString() : text);
    return [201, { sha }];
  }
  if (method === "POST" && /\/git\/trees$/.test(path)) {
    const sha = newSha();
    const entries = new Map(trees.get(b.base_tree ?? "") ?? []);
    for (const e of entriesIn) entries.set(e.path, e.sha);
    trees.set(sha, entries);
    return [201, { sha }];
  }
  if (method === "POST" && /\/git\/commits$/.test(path)) {
    const sha = newSha();
    commits.set(sha, treeSha);
    return [201, { sha, tree: { sha: treeSha } }];
  }
  if (method === "GET" && /\/git\/commits\/\w+$/.test(path)) {
    const sha = path.split("/").pop() as string;
    return [200, { sha, tree: { sha: commits.get(sha) ?? FAKE_SHA } }];
  }
  if (method === "GET" && /\/git\/blobs\/\w+$/.test(path)) {
    const sha = path.split("/").pop() as string;
    const text = blobs.get(sha) ?? "";
    return [
      200,
      { sha, size: text.length, encoding: "base64", content: Buffer.from(text).toString("base64") },
    ];
  }
  if (method === "POST" && /\/git\/refs$/.test(path)) {
    if (refs.has(ref0)) return [422, { message: "Reference already exists" }];
    refs.add(ref0);
    materialise(sha0);
    return [201, { ref: ref0, object: { sha: sha0, type: "commit" } }];
  }
  const ref = /\/git\/refs?\/(.+)$/.exec(path)?.[1];
  if (ref !== undefined) {
    const full = ref.startsWith("refs/") ? ref : `refs/${ref}`;
    if (method === "PATCH") {
      materialise(sha0);
      return [200, { ref: full, object: { sha: sha0, type: "commit" } }];
    }
    if (method === "GET") {
      return refs.has(full)
        ? [200, { ref: full, object: { sha: FAKE_SHA, type: "commit" } }]
        : [404, { message: "Not Found" }];
    }
  }
  return undefined;
}

function restRoute(method: string, rawPath: string, body: unknown): Reply {
  const [path = rawPath, search = ""] = rawPath.split("?");
  const entity = genericRestEntity();

  const file = /\/contents\/(.+)$/.exec(path)?.[1];
  if (file !== undefined) {
    const key = decodeURIComponent(file);
    if (method === "GET") {
      const stored = contents.get(key);
      return stored ? [200, fileBody(key, stored)] : [404, { message: "Not Found" }];
    }
    if (method === "PUT") {
      const text = Buffer.from(String((body as { content?: string })?.content ?? ""), "base64");
      const sha = `${(++writes).toString(16).padStart(40, "2")}`;
      contents.set(key, { sha, text: text.toString("utf8") });
      return [200, { content: { sha, path: key }, commit: { sha: FAKE_SHA } }];
    }
    if (method === "DELETE") {
      contents.delete(key);
      return [200, { commit: { sha: FAKE_SHA } }];
    }
  }

  const git = gitRoute(method, path, body);
  if (git) return git;

  if (method === "DELETE") return [204];

  if (method === "PUT" && /\/pulls\/\d+\/merge$/.test(path)) {
    return [200, { merged: true, sha: FAKE_SHA, message: "Pull Request successfully merged" }];
  }
  if (/\/actions\/(workflows|runs)(\/\d+\/runs)?$/.test(path) && method === "GET") {
    return /workflows$/.test(path)
      ? [200, { total_count: 1, workflows: [entity] }]
      : [200, { total_count: 1, workflow_runs: [entity] }];
  }
  if (/\/(dispatches)$/.test(path)) return [204];

  // The legacy registry issue is found by label; no issue carries it, so a label filter is empty.
  if (method === "GET" && /\/issues$/.test(path) && /(^|&)labels=/.test(search)) return [200, []];
  if (method === "GET" && !NAMES_ONE_RESOURCE.test(path)) return [200, [entity]];
  return [200, entity];
}

/**
 * Stubs api.github.com (REST and GraphQL) and the AI provider hosts at the HTTP boundary, so
 * every executor can run without credentials. GraphQL answers carry exactly the fields the query
 * selects (`synthesizeGraphQL`); REST answers come from `restRoute`. `onRequest` is called once
 * per request served.
 */
export function installGitHubStub(onRequest: () => void): void {
  nock.cleanAll();
  nock.disableNetConnect();
  contents.clear();
  writes = 0;
  blobs.clear();
  trees.clear();
  commits.clear();
  refs.clear();

  // An AI provider call must fail fast and non-retryably: an unmatched host is a connection error
  // the SDK retries with back-off.
  for (const host of [
    "https://api.anthropic.com",
    "https://api.openai.com",
    "https://generativelanguage.googleapis.com",
    "https://api.perplexity.ai",
  ]) {
    nock(host)
      .persist()
      .post(/.*/)
      .reply(400, { error: { type: "invalid_request_error", message: "AI provider stubbed" } });
  }

  const github = nock("https://api.github.com").persist();

  github.get(/\/rate_limit/).reply(200, () => {
    onRequest();
    return {
      resources: { core: { limit: 5000, used: 0, remaining: 5000, reset: 4102444800 } },
      rate: { limit: 5000, used: 0, remaining: 5000, reset: 4102444800 },
    };
  });

  // nock 15 hands a reply function the fetch `Request` (a two-parameter function is read as the
  // callback style), so both bodies are read from it.
  github.post(/graphql/i).reply(200, async (request: Request) => {
    onRequest();
    const { query } = JSON.parse(await request.clone().text()) as { query?: string };
    return synthesizeGraphQL(query ?? "") ?? { data: {} };
  });

  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    github.intercept(/.*/, method).reply(async (request: Request): Promise<Reply> => {
      onRequest();
      const text = method === "GET" || method === "DELETE" ? "" : await request.clone().text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      const url = new URL(request.url);
      return restRoute(method, url.pathname + url.search, body);
    });
  }
}
