import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
  type PublicTool,
  registerPublicTools,
  type ToolCallDispatch,
} from "../../../../infrastructure/mcp/register-tools";

const tool: PublicTool = {
  name: "counter",
  description: "d",
  inputSchema: { type: "object", properties: {} },
  outputSchema: {
    type: "object",
    properties: { n: { type: "number" } },
    required: ["n"],
    additionalProperties: false,
  },
  _meta: { schemaVersion: "1.0.0" },
};

async function call(dispatch: ToolCallDispatch) {
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: {} });
  registerPublicTools(server, [tool], dispatch);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client.callTool({ name: "counter", arguments: {} });
}

const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

describe("a tool's published outputSchema is enforced inside the error contract", () => {
  it("passes a conforming result through with its structuredContent", async () => {
    const result = await call(async () => ({
      content: text({ n: 1 }),
      structuredContent: { n: 1 },
    }));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ n: 1 });
  });

  it("answers a result that violates the schema with isError and a code, not a protocol error, and keeps the data", async () => {
    const result = await call(async () => ({
      content: text({ n: "one" }),
      structuredContent: { n: "one" },
    }));

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "OutputContractViolation" });
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain("one");
  });

  it("answers a non-error result without structuredContent the same way", async () => {
    const result = await call(async () => ({ content: text("plain") }));

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "OutputContractViolation" });
  });

  it("leaves an error result alone: its code is the caller's cue", async () => {
    const result = await call(async () => ({
      content: text({ ok: false }),
      isError: true,
      _meta: { error: { code: "LABEL_EXISTS" } },
    }));

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "LABEL_EXISTS" });
  });
});
