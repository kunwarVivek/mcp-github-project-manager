import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import {
  clientSupportsSampling,
  createClientSamplingFn,
} from "../../../../services/ai/SamplingLanguageModel";

const KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "PERPLEXITY_API_KEY",
  "AI_MAIN_MODEL",
  "AI_FALLBACK_MODEL",
  "AI_PRD_MODEL",
  "AI_RESEARCH_MODEL",
];

/** A keyless server wired exactly like index.ts: sampling fallback gated on the connected client. */
async function connect(clientCapabilities: Record<string, unknown>) {
  const mcp = new McpServer({ name: "s", version: "0" }, { capabilities: {} });
  const currentServer = () => mcp.server;
  const factory = AIServiceFactory.getInstance();
  factory.setSamplingProvider(createClientSamplingFn(currentServer), () =>
    clientSupportsSampling(currentServer)
  );
  const client = new Client({ name: "c", version: "0" }, { capabilities: clientCapabilities });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handshake = () => Promise.all([mcp.connect(serverSide), client.connect(clientSide)]);
  return { factory, handshake };
}

describe("sampling fallback availability follows the connected client", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of KEY_VARS) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    Reflect.set(AIServiceFactory, "instance", undefined);
  });

  afterEach(() => {
    for (const name of KEY_VARS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    Reflect.set(AIServiceFactory, "instance", undefined);
  });

  it("reports AI unavailable when the client declared no sampling capability", async () => {
    const { factory, handshake } = await connect({});
    await handshake();

    expect(factory.isAIAvailable()).toBe(false);
    expect(factory.getBestAvailableModel()).toBeNull();
  });

  it("reports AI available when the client declared sampling", async () => {
    const { factory, handshake } = await connect({ sampling: {} });
    await handshake();

    expect(factory.isAIAvailable()).toBe(true);
    expect(factory.getBestAvailableModel()).not.toBeNull();
  });

  it("reports AI unavailable before any client has connected", async () => {
    const { factory } = await connect({ sampling: {} });

    expect(factory.isAIAvailable()).toBe(false);
  });
});
