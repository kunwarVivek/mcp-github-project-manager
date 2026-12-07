import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STDIO_TEST_TIMEOUT_MS, StdioServer } from "./utils/StdioServer";

/**
 * The hints must reach a real client over the real stdio server. A unit test
 * against a fake `setRequestHandler` passed while the live server still
 * answered "Tool list_projects not found".
 */
describe("tool-call hints over stdio", () => {
  let server: StdioServer | undefined;

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it(
    "names the compound tool and action for a retired granular tool",
    async () => {
      server = StdioServer.start({ env: { AGENT_RECLAIM_ENABLED: "false" } });
      await server.initialize();

      const response = await server.request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      });

      expect(JSON.stringify(response.error)).toMatch(/manage_project.*action.*list/);
    },
    STDIO_TEST_TIMEOUT_MS
  );

  it(
    "lists the valid actions for an invalid action",
    async () => {
      server = StdioServer.start({ env: { AGENT_RECLAIM_ENABLED: "false" } });
      await server.initialize();

      const response = await server.request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "manage_milestones", arguments: { action: "frobnicate" } },
      });

      const result = response.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/frobnicate/);
      expect(result.content[0].text).toMatch(/Valid actions:.*list/);
    },
    STDIO_TEST_TIMEOUT_MS
  );
});
