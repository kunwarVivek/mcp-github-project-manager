import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENT_FIELDS } from "../../../../domain/agent-orchestration-types";
import { effectOf, effectOfCall } from "../../../../infrastructure/tools/compound/shared/spec";
import { specTools } from "../../../../infrastructure/tools/compound/tools";
import {
  type DoctorConfig,
  type DoctorDeps,
  type DoctorHealthSnapshot,
  DoctorService,
  type ProjectCandidates,
} from "../../../../services/ops/DoctorService";

const healthy: DoctorHealthSnapshot = {
  services: {
    github: {
      connected: true,
      authentication: { mode: "token", source: "env" },
      rateLimits: {
        core: { remaining: 4900, limit: 5000 },
        graphql: { remaining: 4900, limit: 5000 },
      },
    },
    ai: {
      available: true,
      circuitState: "closed",
      models: { available: ["main"], unavailable: [] },
    },
  },
};

const config: DoctorConfig = {
  eventsEnabled: false,
  eventsAuthConfigured: false,
  eventsAllowUnauthenticated: false,
  webhookSecretConfigured: false,
  webhookAllowUnsigned: false,
  webhookHost: "127.0.0.1",
  auditEnabled: true,
  readOnly: false,
  denyActions: [],
  rateLimitFloor: 100,
};

function cli(provider: string) {
  return {
    provider,
    binary: provider === "claude-cli" ? "claude" : "codex",
    installed: true,
    version: "1.0.0",
    loggedIn: true as boolean | undefined,
    selectedRoles: [] as string[],
    loginCommand: provider === "claude-cli" ? "claude /login" : "codex login",
  };
}

function doctor(overrides: Partial<DoctorDeps> & { cfg?: Partial<DoctorConfig> } = {}) {
  const { cfg, ...deps } = overrides;
  return new DoctorService({
    health: async () => healthy,
    config: () => ({ ...config, ...cfg }),
    now: () => new Date("2026-12-07T00:00:00Z"),
    ...deps,
  });
}

describe("DoctorService", () => {
  it("reports ok when everything checks out", async () => {
    const report = await doctor({
      scopes: async () => ({ status: "known", scopes: ["repo", "project"] }),
      projectFieldNames: async () => Object.values(AGENT_FIELDS),
      registryExists: async () => true,
      storage: async () => [{ label: "cache", envVar: "CACHE_DIRECTORY", path: "/c" }],
    }).run({ projectId: "PVT_1" });
    expect(report.findings).toEqual([]);
    expect(report.status).toBe("ok");
    expect(report.checks["project-fields"]).toBe("pass");
  });

  it("names a missing agent field and offers the setup_fields call as the fix", async () => {
    const present = Object.values(AGENT_FIELDS).filter((f) => f !== AGENT_FIELDS.HEARTBEAT_AT);
    const report = await doctor({ projectFieldNames: async () => present }).run({
      projectId: "PVT_1",
    });
    const finding = report.findings.find((f) => f.id === "project-fields.missing");
    expect(finding?.message).toContain("agent_heartbeat_at");
    expect(finding?.fix?.nextAction).toMatchObject({
      tool: "agent_manage",
      args: { action: "setup_fields", projectId: "PVT_1" },
    });
    expect(report.status).toBe("degraded");
  });

  it("skips the field check when no project is given", async () => {
    const report = await doctor({ projectFieldNames: async () => [] }).run();
    expect(report.checks["project-fields"]).toBe("skipped");
    expect(report.findings).toEqual([]);
  });

  it("is broken, with a sign-in fix, when no credential exists", async () => {
    const report = await doctor({
      health: async () => ({
        services: {
          ...healthy.services,
          github: { connected: false, error: { kind: "not_configured", message: "none" } },
        },
      }),
    }).run();
    expect(report.status).toBe("broken");
    expect(report.findings[0]).toMatchObject({
      id: "credentials.not-configured",
      severity: "critical",
    });
    expect(report.findings[0].fix?.command).toBe("auth login");
  });

  it("flags a classic token missing the project scope with the refresh command", async () => {
    const report = await doctor({
      scopes: async () => ({ status: "known", scopes: ["repo"] }),
    }).run();
    expect(report.findings[0]).toMatchObject({
      id: "credentials.missing-scope",
      severity: "critical",
    });
    expect(report.findings[0].fix?.command).toContain("project");
  });

  it("warns on a nearly exhausted bucket and is critical below the floor", async () => {
    const low = (graphql: number) => async (): Promise<DoctorHealthSnapshot> => ({
      services: {
        ...healthy.services,
        github: {
          ...healthy.services.github,
          rateLimits: {
            core: { remaining: 4900, limit: 5000 },
            graphql: { remaining: graphql, limit: 5000, resetAt: "2026-12-07T01:00:00Z" },
          },
        },
      },
    });
    expect((await doctor({ health: low(400) }).run()).findings[0]).toMatchObject({
      id: "rate-limit.graphql",
      severity: "warning",
    });
    const critical = (await doctor({ health: low(50) }).run()).findings[0];
    expect(critical.severity).toBe("critical");
    expect(critical.message).toContain("2026-12-07T01:00:00Z");
  });

  it("is critical, naming the env var, when the cache or audit directory is not writable", async () => {
    const report = await doctor({
      storage: async () => [
        {
          label: "cache",
          envVar: "CACHE_DIRECTORY",
          path: "/root/.mcp-cache",
          error: "EACCES: permission denied",
        },
        { label: "audit log", envVar: "AUDIT_LOG_PATH", path: "/audit" },
      ],
    }).run();
    expect(report.status).toBe("broken");
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].fix?.env?.name).toBe("CACHE_DIRECTORY");
    expect(report.checks.storage).toBe("fail");
  });

  it("is critical when the registry branch cannot be reached", async () => {
    const report = await doctor({
      registryExists: async () => {
        throw new Error("403 forbidden");
      },
    }).run();
    expect(report.findings[0]).toMatchObject({ id: "registry.unreachable", severity: "critical" });
  });

  it("flags unauthenticated events on a public interface as critical", async () => {
    const report = await doctor({
      cfg: { eventsEnabled: true, eventsAllowUnauthenticated: true, webhookHost: "0.0.0.0" },
    }).run();
    expect(report.findings[0]).toMatchObject({
      id: "events.unauthenticated",
      severity: "critical",
    });
  });

  it("warns when the audit log is off and lists critical findings first", async () => {
    const report = await doctor({
      cfg: { auditEnabled: false },
      registryExists: async () => {
        throw new Error("nope");
      },
    }).run();
    expect(report.findings.map((f) => f.severity)).toEqual(["critical", "warning"]);
    expect(report.findings[1].fix?.env).toEqual({ name: "AUDIT_LOG_ENABLED", value: "true" });
  });
});

const OWNER_PROJECTS: ProjectCandidates = {
  totalCount: 12,
  projects: [
    {
      number: 9,
      title: "Roadmap",
      id: "PVT_9",
      url: "https://github.com/orgs/o/projects/9",
      closed: false,
    },
    {
      number: 4,
      title: "Backlog",
      id: "PVT_4",
      url: "https://github.com/orgs/o/projects/4",
      closed: false,
    },
  ],
};

describe("DoctorService project id", () => {
  it("lists the owner's open projects when PROJECT_ID is not set, suggesting the newest", async () => {
    const report = await doctor({
      projectFieldNames: async () => Object.values(AGENT_FIELDS),
      ownerProjects: async () => OWNER_PROJECTS,
    }).run();

    const finding = report.findings.find((f) => f.id === "project-fields.id-missing");
    expect(finding?.severity).toBe("warning");
    expect(finding?.candidates).toEqual(OWNER_PROJECTS.projects);
    expect(finding?.message).toContain("2 of 12");
    expect(finding?.fix?.env).toEqual({ name: "PROJECT_ID", value: "PVT_9" });
    expect(report.checks["project-fields"]).toBe("warn");
  });

  it("still asks for PROJECT_ID when the owner's projects cannot be listed", async () => {
    const report = await doctor({
      projectFieldNames: async () => [],
      ownerProjects: async () => {
        throw new Error("boom");
      },
    }).run();

    const finding = report.findings.find((f) => f.id === "project-fields.id-missing");
    expect(finding?.candidates).toBeUndefined();
    expect(finding?.fix?.env).toEqual({ name: "PROJECT_ID" });
  });

  it("lists the candidates next to an unreadable PROJECT_ID", async () => {
    const report = await doctor({
      projectFieldNames: async () => {
        throw new Error("Project PVT_bad not found or not accessible.");
      },
      ownerProjects: async () => OWNER_PROJECTS,
    }).run({ projectId: "PVT_bad" });

    const finding = report.findings.find((f) => f.id === "project-fields.unreadable");
    expect(finding?.candidates?.map((p) => p.id)).toEqual(["PVT_9", "PVT_4"]);
  });
});

describe("DoctorService findings always say how to resolve them", () => {
  type Health = DoctorHealthSnapshot["services"];
  const withServices = (over: Partial<Health>): DoctorHealthSnapshot => ({
    services: { ...healthy.services, ...over },
  });
  const github = (error?: {
    kind: "not_configured" | "bad_credentials" | "missing_scope" | "rate_limited" | "network";
  }) =>
    withServices({
      github: { connected: false, error: error ? { ...error, message: "x" } : undefined },
    } as Partial<Health>);
  const scopes = (s: NonNullable<DoctorDeps["scopes"]>) => ({ scopes: s });
  const bucket = (remaining: number) => ({ remaining, limit: 5000 });
  const events = { eventsEnabled: true, webhookHost: "0.0.0.0" };
  const AVAILABLE_AI = {
    available: true,
    circuitState: "closed",
    models: { available: ["main"], unavailable: [] },
  };
  const UNAVAILABLE = withServices({
    ai: { available: false, circuitState: "closed", models: { available: [], unavailable: [] } },
  });

  /** Every scenario the doctor can be asked about, together reaching each finding id. */
  const SCENARIOS: Array<[string, Partial<DoctorDeps> & { cfg?: Partial<DoctorConfig> }]> = [
    ["no credential", { health: async () => github({ kind: "not_configured" }) }],
    ["bad credential", { health: async () => github({ kind: "bad_credentials" }) }],
    ["credential scope", { health: async () => github({ kind: "missing_scope" }) }],
    ["rate limited", { health: async () => github({ kind: "rate_limited" }) }],
    ["network", { health: async () => github({ kind: "network" }) }],
    ["unknown connection failure", { health: async () => github() }],
    ["missing scope", scopes(async () => ({ status: "known", scopes: [] }))],
    ["rejected token", scopes(async () => ({ status: "rejected" }))],
    ["fine-grained token", scopes(async () => ({ status: "unknown" }))],
    [
      "quota",
      {
        health: async () =>
          withServices({
            github: {
              ...healthy.services.github,
              rateLimits: { core: bucket(10), graphql: bucket(300) },
            },
          }),
      },
    ],
    [
      "fields unreadable",
      {
        projectFieldNames: async () => {
          throw new Error("nope");
        },
      },
    ],
    ["fields missing", { projectFieldNames: async () => [] }],
    [
      "fields unreadable, owner projects listed",
      {
        projectFieldNames: async () => {
          throw new Error("not found");
        },
        ownerProjects: async () => OWNER_PROJECTS,
      },
    ],
    ["registry absent", { registryExists: async () => false }],
    [
      "registry unreachable",
      {
        registryExists: async () => {
          throw new Error("403");
        },
      },
    ],
    [
      "events open",
      { cfg: { ...events, eventsAllowUnauthenticated: true, webhookAllowUnsigned: true } },
    ],
    ["events no auth", { cfg: events }],
    [
      "storage",
      {
        storage: async () => [
          { label: "cache", envVar: "CACHE_DIRECTORY", path: "/c", error: "EACCES" },
        ],
      },
    ],
    [
      "ai unavailable",
      {
        health: async () =>
          withServices({
            ai: {
              available: false,
              circuitState: "closed",
              models: { available: [], unavailable: [] },
            },
          }),
      },
    ],
    [
      "ai circuit open",
      {
        health: async () =>
          withServices({
            ai: {
              available: true,
              circuitState: "open",
              models: { available: ["main"], unavailable: [] },
            },
          }),
      },
    ],
    [
      "ai sampling registered but the client has none",
      {
        health: async () => UNAVAILABLE,
        aiSampling: () => ({ registered: true, usable: false }),
      },
    ],
    [
      "ai sampling serving",
      {
        health: async () => withServices({ ai: AVAILABLE_AI }),
        aiSampling: () => ({ registered: true, usable: true }),
      },
    ],
    [
      "allow-list invalid",
      { cfg: { repoAllowList: { error: "GITHUB_REPO_ALLOWLIST is invalid: x." } } },
    ],
    [
      "allow-list without a default repo",
      { cfg: { repo: { owner: "", repo: "" }, repoAllowList: { entries: ["acme/api"] } } },
    ],
    [
      "allow-list only repeats the default repo",
      { cfg: { repo: { owner: "acme", repo: "api" }, repoAllowList: { entries: ["ACME/api"] } } },
    ],
    ["policy", { cfg: { auditEnabled: false, readOnly: true, denyActions: ["x.y"] } }],
    [
      "ai cli probe failure",
      {
        aiClis: async () => {
          throw new Error("spawn exploded");
        },
      },
    ],
    [
      "ai clis: missing but selected, logged out and selected, unselected",
      {
        aiClis: async () => [
          { ...cli("claude-cli"), installed: false, selectedRoles: ["main"] },
          { ...cli("codex-cli"), loggedIn: false, selectedRoles: ["prd"] },
          { ...cli("claude-cli"), loggedIn: true, selectedRoles: [] },
          { ...cli("codex-cli"), loggedIn: true, selectedRoles: ["main"] },
          { ...cli("codex-cli"), loggedIn: false, selectedRoles: [] },
        ],
      },
    ],
  ];

  async function allFindings() {
    const found = [];
    // No PROJECT_ID: the doctor lists the owner's projects instead.
    found.push(
      ...(
        await doctor({
          projectFieldNames: async () => Object.values(AGENT_FIELDS),
          registryExists: async () => true,
          ownerProjects: async () => OWNER_PROJECTS,
        }).run()
      ).findings
    );
    for (const [, scenario] of SCENARIOS) {
      const report = await doctor({
        projectFieldNames: async () => Object.values(AGENT_FIELDS),
        registryExists: async () => true,
        ...scenario,
      }).run({ projectId: "PVT_1" });
      found.push(...report.findings);
    }
    return found;
  }

  it("gives every warning and critical finding a fix (reason plus a call, env var or command)", async () => {
    const findings = await allFindings();
    expect(findings.length).toBeGreaterThan(20);
    for (const finding of findings.filter((f) => f.severity !== "info")) {
      expect(finding.fix, `${finding.id} has no fix`).toBeDefined();
      const { nextAction, env, command } = finding.fix ?? {};
      expect(finding.fix?.reason.length, `${finding.id} fix has no reason`).toBeGreaterThan(0);
      expect(
        nextAction !== undefined || env !== undefined || command !== undefined,
        `${finding.id} fix names no call, env var or command`
      ).toBe(true);
    }
  });

  it("covers every finding id the service can emit", async () => {
    const emitted = new Set((await allFindings()).map((f) => f.id));
    const source = readFileSync(
      new URL("../../../../services/ops/DoctorService.ts", import.meta.url),
      "utf8"
    );
    const declared = [...source.matchAll(/\bid: ["`]([a-z.-]+)["`]/g)].map((m) => m[1]);
    const dynamic = ["rate-limit.core", "rate-limit.graphql", "storage.cache_directory"];
    for (const id of declared) expect(emitted.has(id), `no scenario emits ${id}`).toBe(true);
    for (const id of dynamic) expect(emitted.has(id), `no scenario emits ${id}`).toBe(true);
  });

  it("offers fix calls whose effect is what discover_tools publishes for the action", async () => {
    for (const finding of await allFindings()) {
      const call = finding.fix?.nextAction;
      if (!call) continue;
      const tool = specTools.find((t) => t.name === call.tool);
      const declared = tool ? effectOf(tool, String(call.args.action)) : undefined;
      expect(
        declared,
        `${finding.id}: ${call.tool}.${String(call.args.action)} is not a spec action`
      ).toBeDefined();
      expect(call.effect, finding.id).toBe(effectOfCall(declared ?? "write", call.args));
    }
  });
});

describe("DoctorService AI advice", () => {
  const noAi: DoctorHealthSnapshot = {
    services: {
      ...healthy.services,
      ai: { available: false, circuitState: "closed", models: { available: [], unavailable: [] } },
    },
  };
  const ids = (report: { findings: Array<{ id: string }> }) => report.findings.map((f) => f.id);

  it("API-key case: with nothing configured it names a provider key and the CLI subscription route", async () => {
    const report = await doctor({ health: async () => noAi }).run();
    const finding = report.findings.find((f) => f.id === "ai.unavailable");
    expect(finding?.fix?.reason).toContain("ANTHROPIC_API_KEY");
    expect(finding?.fix?.reason).toContain("claude-cli");
    expect(finding?.fix?.reason).not.toContain("ai-cli");
  });

  it("docker case: nothing configured points at the ai-cli target and the token file", async () => {
    const report = await doctor({ health: async () => noAi, cfg: { inContainer: true } }).run();
    const reason = report.findings.find((f) => f.id === "ai.unavailable")?.fix?.reason;
    expect(reason).toContain("ai-cli");
    expect(reason).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("CLI case: a selected CLI that is missing gets a subscription fix, not an API-key-only one", async () => {
    const missing = { ...cli("claude-cli"), installed: false, selectedRoles: ["main"] };
    const host = await doctor({ health: async () => noAi, aiClis: async () => [missing] }).run();
    expect(ids(host)).not.toContain("ai.unavailable");
    const hostFix = host.findings.find((f) => f.id === "ai.cli.claude-cli.missing")?.fix;
    expect(hostFix?.reason).toContain("npm i -g @anthropic-ai/claude-code");

    const docker = await doctor({
      health: async () => noAi,
      aiClis: async () => [missing],
      cfg: { inContainer: true },
    }).run();
    const dockerFix = docker.findings.find((f) => f.id === "ai.cli.claude-cli.missing")?.fix;
    expect(dockerFix?.reason).toContain("ai-cli");
    expect(dockerFix?.reason).toContain("SECRETS_HOST_DIR/CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("docker case: a logged-out Claude CLI is told to mount a setup-token secret", async () => {
    const out = { ...cli("claude-cli"), loggedIn: false, selectedRoles: ["main"] };
    const report = await doctor({ aiClis: async () => [out], cfg: { inContainer: true } }).run();
    const fix = report.findings.find((f) => f.id === "ai.cli.claude-cli.not-logged-in")?.fix;
    expect(fix?.command).toBe("claude setup-token");
    expect(fix?.reason).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("a working selected CLI never produces an 'AI will fail' finding", async () => {
    const ready = { ...cli("claude-cli"), selectedRoles: ["main"] };
    const report = await doctor({ health: async () => noAi, aiClis: async () => [ready] }).run();
    expect(ids(report)).not.toContain("ai.unavailable");
    expect(report.findings.some((f) => /will fail/.test(f.message))).toBe(false);
  });

  it("sampling case: a usable sampling fallback is reported as serving, not as failing", async () => {
    const report = await doctor({
      aiSampling: () => ({ registered: true, usable: true }),
    }).run();
    expect(ids(report)).toEqual(["ai.sampling-active"]);
    expect(report.status).toBe("ok");
  });

  it("sampling case: a client without sampling is told AI is refused and what to configure", async () => {
    const report = await doctor({
      health: async () => noAi,
      aiSampling: () => ({ registered: true, usable: false }),
    }).run();
    expect(ids(report)).toEqual(["ai.sampling-unsupported"]);
    const finding = report.findings[0];
    expect(finding.message).toContain("do not as of 2026-12");
    expect(finding.message).not.toContain("will fail");
  });
});

describe("DoctorService repository allow-list", () => {
  const withList = (cfg: Partial<DoctorConfig>) => doctor({ cfg }).run();

  it("is silent when the list adds other repositories", async () => {
    const report = await withList({
      repo: { owner: "acme", repo: "api" },
      repoAllowList: { entries: ["acme/api", "acme/*", "other/lib"] },
    });
    expect(report.findings).toEqual([]);
  });

  it("is silent when no allow-list is set", async () => {
    expect((await withList({ repo: { owner: "acme", repo: "api" } })).findings).toEqual([]);
  });

  it("warns when the list cannot be parsed", async () => {
    const report = await withList({
      repoAllowList: { error: "GITHUB_REPO_ALLOWLIST is invalid: x." },
    });
    expect(report.findings[0]).toMatchObject({
      id: "policy.allowlist-invalid",
      severity: "warning",
    });
    expect(report.status).toBe("degraded");
  });

  it("says a list that only repeats the default repository allows nothing extra", async () => {
    const report = await withList({
      repo: { owner: "acme", repo: "api" },
      repoAllowList: { entries: ["acme/API"] },
    });
    expect(report.findings[0]).toMatchObject({
      id: "policy.allowlist-redundant",
      severity: "info",
    });
  });

  it("warns when a list is set but the default repository is not a valid owner/repo", async () => {
    const report = await withList({
      repo: { owner: "", repo: "" },
      repoAllowList: { entries: ["acme/api"] },
    });
    expect(report.findings[0].id).toBe("policy.allowlist-no-default");
  });
});

describe("DoctorService project fence", () => {
  const fence = (owners: Record<string, string>) => async (id: string) =>
    owners[id] === undefined
      ? undefined
      : { allowed: owners[id] === "me", owner: owners[id], allowedOwners: ["me"] };

  it("warns, with the allow-list fix, for a PROJECT_ID and an A2A_PROJECT_ID owned outside the fence", async () => {
    const report = await doctor({
      configuredProjects: () => [
        { setting: "PROJECT_ID", projectId: "PVT_evil" },
        { setting: "A2A_PROJECT_ID", projectId: "PVT_mine" },
        { setting: "A2A_PROJECT_ID", projectId: "PVT_other" },
      ],
      projectFence: fence({ PVT_evil: "evil", PVT_mine: "me", PVT_other: "stranger" }),
    }).run();
    expect(report.findings.map((f) => f.id)).toEqual([
      "policy.project-outside-fence.project_id",
      "policy.project-outside-fence.a2a_project_id",
    ]);
    expect(report.findings[0]).toMatchObject({ severity: "warning", area: "policy" });
    expect(report.findings[0].fix?.reason).toContain("GITHUB_REPO_ALLOWLIST");
    expect(report.status).toBe("degraded");
  });

  it("says nothing when the owner cannot be resolved", async () => {
    const report = await doctor({
      configuredProjects: () => [
        { setting: "PROJECT_ID", projectId: "PVT_a" },
        { setting: "A2A_PROJECT_ID", projectId: "PVT_b" },
      ],
      projectFence: async (id) => {
        if (id === "PVT_a") throw new Error("offline");
        return undefined;
      },
    }).run();
    expect(report.findings).toEqual([]);
  });
});
