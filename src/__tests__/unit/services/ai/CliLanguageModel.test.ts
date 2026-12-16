import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateObject, generateText } from "ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { traceContext } from "../../../../infrastructure/observability/CorrelationContext";
import { AIResiliencePolicy } from "../../../../infrastructure/resilience/AIResiliencePolicy";
import { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import { claudeBackend, codexBackend } from "../../../../services/ai/CliBackends";
import { CliProviderError } from "../../../../services/ai/CliLanguageModel";
import { probeCli, rolesSelecting } from "../../../../services/ai/CliProbe";
import { DoctorService } from "../../../../services/ops/DoctorService";

/**
 * A fake CLI (node shebang) that emits the real output shapes captured from
 * `claude -p --output-format json` (Claude Code 2.1.337). The Codex JSONL shapes
 * (`thread.started` / `item.completed` / `turn.completed` / `turn.failed`) are
 * NOT captured from a live Codex: it is not logged in on the development
 * machine, so the Codex path is covered by this fake only.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "text";
const log = (entry) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n");
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  const entry = { args, stdin, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, cwd: process.cwd(), start: Date.now() };
  if (args[0] === "--version") return console.log("9.9.9 (Fake)");
  if (args[0] === "auth" && args[1] === "status") {
    console.log(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_IN !== "no", authMethod: "claude.ai" }));
    return;
  }
  if (args[0] === "login" && args[1] === "status") {
    console.log(process.env.FAKE_LOGGED_IN === "no" ? "Not logged in" : "Logged in using ChatGPT");
    process.exit(process.env.FAKE_LOGGED_IN === "no" ? 1 : 0);
  }
  if (process.env.FAKE_SCHEMA_FILE && args.includes("--output-schema")) {
    entry.schemaFile = fs.readFileSync(args[args.indexOf("--output-schema") + 1], "utf8");
  }
  log(entry);
  const attempt = process.env.FAKE_COUNTER
    ? (() => { const n = Number(fs.existsSync(process.env.FAKE_COUNTER) ? fs.readFileSync(process.env.FAKE_COUNTER, "utf8") : 0) + 1; fs.writeFileSync(process.env.FAKE_COUNTER, String(n)); return n; })()
    : 1;
  const done = () => {
    if (args[0] === "exec") return codex(attempt);
    return claude(attempt);
  };
  const usage = { input_tokens: 2, cache_creation_input_tokens: 5848, cache_read_input_tokens: 100, output_tokens: 125 };
  function claude(n) {
    const base = { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0.0123, usage };
    if (["text", "slow", "concurrency"].includes(mode)) return console.log(JSON.stringify({ ...base, result: "Alex Morgan" }));
    if (mode === "object") return console.log(JSON.stringify({ ...base, result: '{"name":"Alex","age":32}', structured_output: { name: "Alex", age: 32 } }));
    if (mode === "repair") {
      const result = n === 1 ? "Sure! here you go: name=Alex" : '\`\`\`json\\n{"name":"Alex","age":32}\\n\`\`\`';
      return console.log(JSON.stringify({ ...base, result }));
    }
    if (mode === "unauth") {
      console.log(JSON.stringify({ ...base, is_error: true, terminal_reason: "api_error", api_error_status: 401, result: "Failed to authenticate. API Error: 401 Invalid bearer token", usage: { input_tokens: 0, output_tokens: 0 } }));
      process.exit(1);
    }
    if (mode === "quota") {
      console.log(JSON.stringify({ ...base, is_error: true, result: "Claude usage limit reached. Your limit will reset at 5pm." }));
      process.exit(1);
    }
    if (mode === "garbage") { process.stderr.write("boom: segmentation fault"); process.exit(3); }
  }
  function codex(n) {
    const out = (e) => console.log(JSON.stringify(e));
    out({ type: "thread.started", thread_id: "t1" });
    out({ type: "turn.started" });
    if (mode === "unauth") {
      out({ type: "error", message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" });
      out({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" } });
      process.exit(1);
    }
    const text = mode === "object" ? '{"name":"Alex","age":32}' : "pong";
    out({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } });
    out({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 20 } });
  }
  if (mode === "slow") return setTimeout(done, 5000);
  if (mode === "concurrency") return setTimeout(() => { log({ end: Date.now() }); done(); }, 150);
  done();
});
`;

/** The CliProviderError inside whatever the AI SDK wrapped it in. */
function typed(error: unknown): CliProviderError {
  for (let e = error as { cause?: unknown; lastError?: unknown } | undefined; e; ) {
    if (e instanceof CliProviderError) return e;
    e = (e.lastError ?? e.cause) as typeof e;
  }
  throw error;
}

const PERSON = z.object({ name: z.string(), age: z.number() });

describe("CLI language model providers", () => {
  let dir: string;
  let fake: string;
  const touched = [
    "AI_MAIN_PROVIDER",
    "AI_MAIN_MODEL",
    "AI_RESEARCH_PROVIDER",
    "AI_RESEARCH_MODEL",
    "AI_MAIN_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GOOGLE_API_KEY",
    "PERPLEXITY_API_KEY",
    "GOOGLE_VERTEX_PROJECT",
    "CLAUDE_CLI_PATH",
    "CODEX_CLI_PATH",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "AI_CLI_TIMEOUT_MS",
    "AI_CLI_MAX_CONCURRENCY",
    "FAKE_MODE",
    "FAKE_LOG",
    "FAKE_COUNTER",
    "FAKE_SCHEMA_FILE",
    "FAKE_LOGGED_IN",
  ];
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-model-test-"));
    fake = join(dir, "fake-cli.cjs");
    writeFileSync(fake, FAKE_CLI);
    chmodSync(fake, 0o755);
    for (const name of touched) saved[name] = process.env[name];
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  beforeEach(() => {
    for (const name of touched) delete process.env[name];
    process.env.CLAUDE_CLI_PATH = fake;
    process.env.CODEX_CLI_PATH = fake;
    process.env.AI_MAIN_PROVIDER = "claude-cli";
    process.env.FAKE_LOG = join(dir, `log-${Math.random().toString(36).slice(2)}.jsonl`);
    // The real child env is an allow-list; the fake CLI's test controls (FAKE_*) ride on top of it.
    for (const backend of [claudeBackend, codexBackend]) {
      const real = backend.childEnv.bind(backend);
      vi.spyOn(backend, "childEnv").mockImplementation(() => ({
        ...real(),
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => name.startsWith("FAKE_"))
        ),
      }));
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of touched) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const model = () => {
    const m = AIServiceFactory.getInstance().getModel("main");
    if (!m) throw new Error("model expected");
    return m;
  };
  const calls = () =>
    readFileSync(process.env.FAKE_LOG as string, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  describe("selection", () => {
    it("is selected only by explicit AI_<ROLE>_PROVIDER and needs no model or key", () => {
      expect(AIServiceFactory.getInstance().getModel("main")).not.toBeNull();
      expect(AIServiceFactory.getInstance().getModel("research")).toBeNull();
    });

    it("never auto-selects a CLI that is installed", () => {
      delete process.env.AI_MAIN_PROVIDER;
      process.env.AI_MAIN_MODEL = "claude-sonnet-4";
      expect(AIServiceFactory.getInstance().getModel("main")).toBeNull();
    });
  });

  describe("claude-cli", () => {
    it("returns text, passes the prompt on stdin and runs tool-less with no MCP servers", async () => {
      process.env.FAKE_MODE = "text";
      process.env.AI_MAIN_MODEL = "sonnet";
      const result = await generateText({
        model: model(),
        system: "Be brief.",
        prompt: "SECRET-PROMPT give a name",
      });
      expect(result.text).toBe("Alex Morgan");
      const [call] = calls();
      expect(call.stdin).toContain("SECRET-PROMPT");
      expect(call.args.join(" ")).not.toContain("SECRET-PROMPT");
      expect(call.args).toEqual(
        expect.arrayContaining([
          "-p",
          "--no-session-persistence",
          "--strict-mcp-config",
          '{"mcpServers":{}}',
        ])
      );
      expect(call.args[call.args.indexOf("--tools") + 1]).toBe("");
      expect(call.args[call.args.indexOf("--model") + 1]).toBe("sonnet");
      expect(call.args[call.args.indexOf("--system-prompt") + 1]).toContain("Be brief.");
    });

    it("meters CLI-reported usage including cache tokens and exposes cost", async () => {
      process.env.FAKE_MODE = "text";
      const sink = { tokens: 0 };
      const result = await traceContext.run(
        { correlationId: "t", startTime: Date.now(), operation: "t", usage: sink },
        () => generateText({ model: model(), prompt: "hi" })
      );
      expect(result.usage.inputTokens).toBe(2 + 5848 + 100);
      expect(result.usage.outputTokens).toBe(125);
      expect(sink.tokens).toBe(2 + 5848 + 100 + 125);
      expect(result.providerMetadata?.["claude-cli"]).toEqual({ costUsd: 0.0123 });
    });

    it("passes the JSON schema to the CLI and parses structured output", async () => {
      process.env.FAKE_MODE = "object";
      const { object } = await generateObject({ model: model(), schema: PERSON, prompt: "person" });
      expect(object).toEqual({ name: "Alex", age: 32 });
      const [call] = calls();
      const schema = JSON.parse(call.args[call.args.indexOf("--json-schema") + 1]);
      expect(schema.properties).toHaveProperty("name");
    });

    it("repairs a non-JSON answer once and sums the usage of both runs", async () => {
      process.env.FAKE_MODE = "repair";
      process.env.FAKE_COUNTER = join(dir, `counter-${Math.random().toString(36).slice(2)}`);
      const { object, usage } = await generateObject({
        model: model(),
        schema: PERSON,
        prompt: "person",
      });
      expect(object).toEqual({ name: "Alex", age: 32 });
      expect(calls()).toHaveLength(2);
      expect(calls()[1].stdin).toContain("not valid JSON");
      expect(usage.outputTokens).toBe(250);
    });

    it("forwards CLAUDE_CODE_OAUTH_TOKEN to the child only", async () => {
      process.env.FAKE_MODE = "text";
      process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-test-token";
      await generateText({ model: model(), prompt: "hi" });
      expect(calls()[0].token).toBe("sk-ant-oat01-test-token");
    });

    it("types a rejected login as AI_UNAVAILABLE with the claude /login fix", async () => {
      process.env.FAKE_MODE = "unauth";
      const error = await generateText({ model: model(), prompt: "hi", maxRetries: 0 }).catch(
        (e) => e
      );
      const cause = typed(error);
      expect(cause).toBeInstanceOf(CliProviderError);
      expect(cause.code).toBe("AI_UNAVAILABLE");
      expect(cause.kind).toBe("not-logged-in");
      expect(cause.retryable).toBe(false);
      expect(cause.message).toContain("claude /login");
      expect(cause.message).toContain("claude setup-token");
    });

    it("types an exhausted subscription quota as a non-retryable AI_CALL_FAILED", async () => {
      process.env.FAKE_MODE = "quota";
      const error = await generateText({ model: model(), prompt: "hi", maxRetries: 0 }).catch(
        (e) => e
      );
      const cause = typed(error);
      expect(cause.kind).toBe("quota");
      expect(cause.code).toBe("AI_CALL_FAILED");
      expect(cause.retryable).toBe(false);
    });

    it("reports a missing binary with an install hint and CLAUDE_CLI_PATH", async () => {
      process.env.CLAUDE_CLI_PATH = join(dir, "no-such-claude");
      const error = await generateText({ model: model(), prompt: "hi", maxRetries: 0 }).catch(
        (e) => e
      );
      const cause = typed(error);
      expect(cause.kind).toBe("not-installed");
      expect(cause.code).toBe("AI_UNAVAILABLE");
      expect(cause.message).toContain("CLAUDE_CLI_PATH");
    });

    it("keeps a generic crash retryable and never echoes the prompt", async () => {
      process.env.FAKE_MODE = "garbage";
      const error = await generateText({
        model: model(),
        prompt: "TOP-SECRET-PROMPT",
        maxRetries: 0,
      }).catch((e) => e);
      const cause = typed(error);
      expect(cause.kind).toBe("failed");
      expect(cause.retryable).toBe(true);
      expect(String(cause.message)).not.toContain("TOP-SECRET-PROMPT");
    });

    it("kills the process and reports a timeout", async () => {
      process.env.FAKE_MODE = "slow";
      process.env.AI_CLI_TIMEOUT_MS = "300";
      const started = Date.now();
      const error = await generateText({ model: model(), prompt: "hi", maxRetries: 0 }).catch(
        (e) => e
      );
      expect(typed(error).kind).toBe("timeout");
      expect(Date.now() - started).toBeLessThan(4000);
    });

    it("caps concurrent CLI processes", async () => {
      process.env.FAKE_MODE = "concurrency";
      process.env.AI_CLI_MAX_CONCURRENCY = "2";
      await Promise.all(
        [1, 2, 3, 4].map(() => generateText({ model: model(), prompt: "hi", maxRetries: 0 }))
      );
      const entries = calls();
      const starts = entries.filter((e) => e.start).map((e) => e.start as number);
      const ends = entries.filter((e) => e.end).map((e) => e.end as number);
      let peak = 0;
      for (const s of starts) {
        peak = Math.max(
          peak,
          starts.filter((o) => o <= s).length - ends.filter((e) => e <= s).length
        );
      }
      expect(starts).toHaveLength(4);
      expect(peak).toBeLessThanOrEqual(2);
    });
  });

  describe("codex-cli (fake binary only; Codex is not logged in on the dev machine)", () => {
    beforeEach(() => {
      process.env.AI_MAIN_PROVIDER = "codex-cli";
      process.env.AI_MAIN_MODEL = "gpt-test";
    });

    it("parses the final agent message and token usage from JSONL, read-only and ephemeral", async () => {
      process.env.FAKE_MODE = "text";
      const result = await generateText({ model: model(), system: "Sys.", prompt: "ping" });
      expect(result.text).toBe("pong");
      expect(result.usage.inputTokens).toBe(1000);
      expect(result.usage.outputTokens).toBe(20);
      const [call] = calls();
      expect(call.args).toEqual(
        expect.arrayContaining([
          "exec",
          "--json",
          "--skip-git-repo-check",
          "--ephemeral",
          "--ignore-user-config",
          "-m",
          "gpt-test",
        ])
      );
      expect(call.args[call.args.indexOf("--sandbox") + 1]).toBe("read-only");
      expect(call.stdin).toContain("Sys.");
      expect(call.stdin).toContain("ping");
    });

    it("hands a strict schema to --output-schema", async () => {
      process.env.FAKE_MODE = "object";
      process.env.FAKE_SCHEMA_FILE = "1";
      const { object } = await generateObject({ model: model(), schema: PERSON, prompt: "person" });
      expect(object).toEqual({ name: "Alex", age: 32 });
      const schema = JSON.parse(calls()[0].schemaFile);
      expect(schema.additionalProperties).toBe(false);
    });

    it("moves a non-strict schema (optional field) into the prompt instead", async () => {
      process.env.FAKE_MODE = "object";
      const loose = z.object({ name: z.string(), age: z.number(), nick: z.string().optional() });
      const { object } = await generateObject({ model: model(), schema: loose, prompt: "person" });
      expect(object.name).toBe("Alex");
      const [call] = calls();
      expect(call.args).not.toContain("--output-schema");
      expect(call.stdin).toContain("JSON Schema");
    });

    it("types a 401 as not-logged-in with the codex login fix", async () => {
      process.env.FAKE_MODE = "unauth";
      const error = await generateText({ model: model(), prompt: "hi", maxRetries: 0 }).catch(
        (e) => e
      );
      const cause = typed(error);
      expect(cause.kind).toBe("not-logged-in");
      expect(cause.message).toContain("codex login");
    });
  });

  describe("resilience", () => {
    it("does not retry an error that declares retryable: false, but retries other failures", async () => {
      const policy = new AIResiliencePolicy({ maxRetries: 3, timeoutMs: 5000 });
      let permanent = 0;
      await policy
        .executeRaw(async () => {
          permanent++;
          throw new CliProviderError("not-logged-in", "nope");
        })
        .catch(() => undefined);
      expect(permanent).toBe(1);

      let transient = 0;
      await policy
        .executeRaw(async () => {
          transient++;
          if (transient < 2) throw new Error("flaky");
          return "ok";
        })
        .catch(() => undefined);
      expect(transient).toBe(2);
    });
  });

  describe("doctor probe", () => {
    it("reports binary, version and login without any model call", async () => {
      const probe = await probeCli("claude-cli");
      expect(probe).toMatchObject({ installed: true, version: "9.9.9 (Fake)", loggedIn: true });
      process.env.FAKE_LOGGED_IN = "no";
      expect((await probeCli("claude-cli")).loggedIn).toBe(false);
      expect((await probeCli("codex-cli")).loggedIn).toBe(false);
      process.env.CODEX_CLI_PATH = join(dir, "missing");
      expect((await probeCli("codex-cli")).installed).toBe(false);
    });

    it("flags an installed CLI that no role selects, and one that is selected but logged out", async () => {
      const status = async (selected: string[], loggedIn: boolean) =>
        new DoctorService({
          health: async () => ({
            services: {
              github: {
                connected: true,
                authentication: { mode: "app-installation", source: "x" },
              },
              ai: {
                available: true,
                circuitState: "closed",
                models: { available: [], unavailable: [] },
              },
            },
          }),
          config: () => ({
            eventsEnabled: false,
            eventsAuthConfigured: false,
            eventsAllowUnauthenticated: false,
            webhookSecretConfigured: false,
            webhookAllowUnsigned: false,
            webhookHost: "127.0.0.1",
            auditEnabled: true,
            readOnly: false,
            denyActions: [],
            rateLimitFloor: 0,
          }),
          aiClis: async () => [
            {
              provider: "claude-cli",
              binary: "claude",
              installed: true,
              version: "2.1.337",
              loggedIn,
              selectedRoles: selected,
              loginCommand: "claude /login",
            },
          ],
        }).run();

      const unselected = (await status([], true)).findings.find(
        (f) => f.id === "ai.cli.claude-cli.not-selected"
      );
      expect(unselected?.message).toContain("installed");
      expect(unselected?.fix?.env).toEqual({ name: "AI_MAIN_PROVIDER", value: "claude-cli" });

      const loggedOut = (await status(["main"], false)).findings.find(
        (f) => f.id === "ai.cli.claude-cli.not-logged-in"
      );
      expect(loggedOut?.severity).toBe("warning");
      expect(loggedOut?.fix?.command).toBe("claude /login");
    });

    it("lists the roles that select a CLI", () => {
      process.env.AI_RESEARCH_PROVIDER = "CLAUDE-CLI";
      expect(rolesSelecting("claude-cli")).toEqual(["main", "research"]);
      expect(rolesSelecting("codex-cli")).toEqual([]);
    });
  });
});
