import { describe, expect, it, vi } from "vitest";
import { AttentionNotifier } from "../../../../infrastructure/mcp/attention-notifier";

type Handler = (request: { params: { uri: string } }) => Promise<unknown>;

/** Just enough of McpServer: the low-level server records handlers and notifications. */
function fakeServer(failSend = false) {
  const handlers = new Map<string, Handler>();
  const sent: string[] = [];
  const server = {
    server: {
      registerCapabilities: vi.fn(),
      setRequestHandler: (method: string, handler: Handler) => handlers.set(method, handler),
      sendResourceUpdated: async ({ uri }: { uri: string }) => {
        if (failSend) throw new Error("not connected");
        sent.push(uri);
      },
    },
  };
  return { server: server as never, handlers, sent };
}

describe("AttentionNotifier", () => {
  it("tells a client subscribed to a role's digest when an insight for that role appears", async () => {
    const notifier = new AttentionNotifier();
    const c = fakeServer();
    notifier.attach(c.server);
    await c.handlers.get("resources/subscribe")?.({ params: { uri: "github://attention/pm" } });

    await notifier.notify(["pm", "orchestrator"]);
    expect(c.sent).toEqual(["github://attention/pm"]);
  });

  it("stays silent for clients that did not subscribe, or that unsubscribed", async () => {
    const notifier = new AttentionNotifier();
    const c = fakeServer();
    notifier.attach(c.server);
    await notifier.notify(["pm"]);
    await c.handlers.get("resources/subscribe")?.({ params: { uri: "github://attention/pm" } });
    await c.handlers.get("resources/unsubscribe")?.({ params: { uri: "github://attention/pm" } });
    await notifier.notify(["pm"]);
    expect(c.sent).toEqual([]);
  });

  it("drops a dead connection without disturbing the others", async () => {
    const notifier = new AttentionNotifier();
    const dead = fakeServer(true);
    const live = fakeServer();
    for (const c of [dead, live]) {
      notifier.attach(c.server);
      await c.handlers.get("resources/subscribe")?.({ params: { uri: "github://attention/em" } });
    }
    await notifier.notify(["em"]);
    await notifier.notify(["em"]);
    expect(live.sent).toEqual(["github://attention/em", "github://attention/em"]);
  });

  it("tells a worker's own digest subscribers, and no other worker's", async () => {
    const notifier = new AttentionNotifier();
    const c = fakeServer();
    notifier.attach(c.server);
    for (const uri of ["github://attention/worker/a1", "github://attention/worker/a2"]) {
      await c.handlers.get("resources/subscribe")?.({ params: { uri } });
    }
    await notifier.notify(["worker"], ["a1"]);
    expect(c.sent).toEqual(["github://attention/worker/a1"]);
  });
});
