import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { reportProgress } from "../../../../domain/progress";
import { createProgressReporter } from "../../../../infrastructure/mcp/progress-context";
import {
  type PublicTool,
  registerPublicTools,
  type ToolCallDispatch,
} from "../../../../infrastructure/mcp/register-tools";

describe("createProgressReporter", () => {
  function setup(minIntervalMs = 250) {
    let t = 0;
    const sent: Array<{ progress: number; total?: number }> = [];
    const report = createProgressReporter((n) => sent.push(n), { minIntervalMs, now: () => t });
    return { report, sent, at: (ms: number) => (t = ms) };
  }

  it("sends the first report, drops those inside the interval, and sends again after it", () => {
    const { report, sent, at } = setup();
    report(1, 10);
    at(100);
    report(2, 10);
    at(250);
    report(3, 10);
    expect(sent.map((n) => n.progress)).toEqual([1, 3]);
  });

  it("never sends a progress that is not above the last one sent", () => {
    const { report, sent, at } = setup(0);
    report(5, 10);
    at(1);
    report(5, 10);
    at(2);
    report(3, 10);
    at(3);
    report(6, 10);
    expect(sent.map((n) => n.progress)).toEqual([5, 6]);
  });

  it("lets the report that reaches total through the throttle", () => {
    const { report, sent } = setup();
    report(1, 2);
    report(2, 2);
    expect(sent.map((n) => n.progress)).toEqual([1, 2]);
  });

  it("sends nothing after close", () => {
    const { report, sent } = setup();
    report.close();
    report(1, 2);
    expect(sent).toEqual([]);
  });
});

const tool: PublicTool = {
  name: "slow",
  description: "d",
  inputSchema: { type: "object", properties: {} },
  _meta: { schemaVersion: "1.0.0" },
};

async function connect(dispatch: ToolCallDispatch) {
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: {} });
  registerPublicTools(server, [tool], dispatch);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

// A fake long service: reports through the domain port like a real one, with the clock stood still
// so only the first and the final report pass the throttle.
const longService: ToolCallDispatch = async () => {
  for (let i = 1; i <= 5; i++) reportProgress(i, 5, `step ${i}`);
  return { content: [{ type: "text", text: "{}" }] };
};

describe("progress over a real MCP client", () => {
  it("delivers increasing progress notifications to a client that sent a token", async () => {
    const client = await connect(longService);
    const seen: Array<{ progress: number; total?: number; message?: string }> = [];

    const result = await client.callTool(
      { name: "slow", arguments: {} },
      { onprogress: (p) => seen.push(p), resetTimeoutOnProgress: true }
    );

    expect(result.isError).toBeFalsy();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]?.progress).toBe(1);
    expect(seen.at(-1)).toMatchObject({ progress: 5, total: 5, message: "step 5" });
    const values = seen.map((p) => p.progress);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(new Set(values).size).toBe(values.length);
  });

  it("sends no notification to a client that sent no token", async () => {
    const client = await connect(longService);
    const seen: unknown[] = [];
    client.setNotificationHandler("notifications/progress", (n) => {
      seen.push(n);
    });

    await client.callTool({ name: "slow", arguments: {} });

    expect(seen).toEqual([]);
  });
});
