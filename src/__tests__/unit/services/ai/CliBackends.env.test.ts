import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeBackend, codexBackend } from "../../../../services/ai/CliBackends";

const SECRETS = {
  GITHUB_TOKEN: "ghp_x",
  GH_TOKEN: "ghs_y",
  SECRETS_DIR: "/run/secrets",
  OPENAI_API_KEY: "sk-openai",
  ANTHROPIC_API_KEY: "sk-ant",
  GOOGLE_API_KEY: "g",
  AI_EMBEDDING_API_KEY: "e",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth",
  AWS_SECRET_ACCESS_KEY: "aws",
};

describe("CLI backend child environment", () => {
  beforeEach(() => {
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("HOME", "/home/u");
    vi.stubEnv("LC_ALL", "C");
    for (const [k, v] of Object.entries(SECRETS)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("codex gets its own OpenAI key and basics, never GitHub or other provider secrets", () => {
    const env = codexBackend.childEnv();
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/u",
      LC_ALL: "C",
      OPENAI_API_KEY: "sk-openai",
    });
    for (const leaked of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "SECRETS_DIR",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "GOOGLE_API_KEY",
      "AI_EMBEDDING_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      expect(env).not.toHaveProperty(leaked);
    }
  });

  it("claude gets its own token and Anthropic key, never GitHub or OpenAI secrets", () => {
    const env = claudeBackend.childEnv();
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      ANTHROPIC_API_KEY: "sk-ant",
    });
    for (const leaked of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "SECRETS_DIR",
      "OPENAI_API_KEY",
      "GOOGLE_API_KEY",
      "AI_EMBEDDING_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      expect(env).not.toHaveProperty(leaked);
    }
  });
});
