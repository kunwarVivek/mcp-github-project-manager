import { Client } from "@modelcontextprotocol/client";
import {
  fromJsonSchema,
  InMemoryTransport,
  type JsonSchemaType,
  McpServer,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ActionPolicy } from "../../../../domain/policy";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { guardUnknownTools } from "../../../../infrastructure/mcp/unknown-tool";
import {
  createMutationAuditLog,
  type MutationAuditRecord,
} from "../../../../infrastructure/observability/MutationAuditLog";
import { specTools } from "../../../../infrastructure/tools/compound/tools";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";
import { parseActionPolicy } from "../../../../services/ops/action-policy";
import { partialFake } from "../../../helpers/aiFakes";

const registry = ToolRegistry.getInstance();
const publicTools = registry.getToolsForMCP();

async function connect(policy: ActionPolicy) {
  const records: MutationAuditRecord[] = [];
  const dispatcher = new ToolDispatcher({
    registry: { getTool: ((n: string) => registry.getTool(n)) as never, execute: vi.fn() as never },
    budget: () => partialFake({}),
    audit: createMutationAuditLog(
      { enabled: true, path: "unused" },
      {
        append: (r) => void records.push(r),
        flush: async () => undefined,
        close: async () => undefined,
      }
    ),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    policy: () => policy,
    rateLimit: () => undefined,
  });
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: {} });
  guardUnknownTools(server.server, publicTools, specTools, (n, a) =>
    dispatcher.policyRefusal(n, a)
  );
  const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
  for (const tool of publicTools) {
    server.registerTool(
      tool.name,
      { inputSchema: fromJsonSchema(tool.inputSchema as JsonSchemaType) },
      handler
    );
  }
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return { client, handler, records };
}

describe("policy answers before argument validation", () => {
  it("read-only: a write with invalid arguments is PolicyDenied and audited", async () => {
    const { client, handler, records } = await connect(parseActionPolicy(true, ""));
    const result = await client.callTool({
      name: "manage_releases",
      arguments: { action: "delete", bogus: 1 },
    });
    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({
      code: "PolicyDenied",
      policy: "read-only",
      action: "delete",
    });
    expect(records).toHaveLength(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it("deny-list: a read with invalid arguments is PolicyDenied", async () => {
    const { client } = await connect(parseActionPolicy(false, "manage_releases.*"));
    const result = await client.callTool({
      name: "manage_releases",
      arguments: { action: "get", bogus: 1 },
    });
    expect(result._meta?.error).toMatchObject({ code: "PolicyDenied", policy: "deny-list" });
  });

  it("read-only: a read with invalid arguments stays InvalidArguments", async () => {
    const { client, handler } = await connect(parseActionPolicy(true, ""));
    const result = await client.callTool({
      name: "manage_releases",
      arguments: { action: "get", bogus: 1 },
    });
    expect(result._meta?.error).toMatchObject({ code: "InvalidArguments" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("read-only: a valid read runs", async () => {
    const { client, handler } = await connect(parseActionPolicy(true, ""));
    const result = await client.callTool({
      name: "manage_releases",
      arguments: { action: "list" },
    });
    expect(result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });

  it("an unknown action keeps the invalid-action refusal", async () => {
    const { client } = await connect(parseActionPolicy(true, "manage_releases.*"));
    const result = await client.callTool({
      name: "manage_releases",
      arguments: { action: "nope" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Invalid action 'nope'");
  });
});
