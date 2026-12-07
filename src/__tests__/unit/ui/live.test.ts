import { describe, expect, it } from "vitest";
import { applyAguiEvent, type LiveStatus, runLive } from "../../../../ui/src/lib/live";

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("applyAguiEvent", () => {
  it("replaces state on snapshot and patches it on delta", () => {
    const a = applyAguiEvent(undefined, { type: "STATE_SNAPSHOT", snapshot: { n: 1 } });
    const b = applyAguiEvent(a.state, {
      type: "STATE_DELTA",
      delta: [{ op: "replace", path: "/n", value: 2 }],
    });
    expect(b).toMatchObject({ state: { n: 2 }, changed: true });
  });

  it("ends the run, keeping the last good state, when a delta cannot apply", () => {
    const step = applyAguiEvent(
      { n: 1 },
      { type: "STATE_DELTA", delta: [{ op: "replace", path: "/zzz", value: 2 }] }
    );
    expect(step).toMatchObject({ state: { n: 1 }, changed: false, ended: "error" });
    expect(applyAguiEvent(undefined, { type: "STATE_DELTA", delta: [] }).ended).toBe("error");
  });
});

describe("runLive", () => {
  const base = { threadId: "t", backoffMs: () => 0, sleep: async () => {} };

  it("streams state to the view, reconnecting for a fresh snapshot after the server closes", async () => {
    const controller = new AbortController();
    const states: unknown[] = [];
    const statuses: LiveStatus[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    await runLive({
      ...base,
      signal: controller.signal,
      forwardedProps: { role: "pm", projectId: "PVT_1" },
      getToken: () => "tok",
      onUnauthorized: () => {},
      onStatus: (s) => statuses.push(s),
      onState: (s) => {
        states.push(s);
        if (states.length === 3) controller.abort();
      },
      fetch: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
        calls += 1;
        return calls === 1
          ? sse([
              { type: "RUN_STARTED" },
              { type: "STATE_SNAPSHOT", snapshot: { n: 1 } },
              { type: "STATE_DELTA", delta: [{ op: "replace", path: "/n", value: 2 }] },
            ])
          : sse([{ type: "STATE_SNAPSHOT", snapshot: { n: 5 } }]);
      }) as unknown as typeof fetch,
    });
    expect(states).toEqual([{ n: 1 }, { n: 2 }, { n: 5 }]);
    expect(statuses).toContain("reconnecting");
    expect(bodies[0]).toMatchObject({
      forwardedProps: { role: "pm", projectId: "PVT_1" },
      threadId: "t",
    });
    expect(bodies[0]?.runId).toBeTruthy();
  });

  it("asks for a token on 401 and stops", async () => {
    let unauthorized = 0;
    let calls = 0;
    await runLive({
      ...base,
      signal: new AbortController().signal,
      getToken: () => undefined,
      onUnauthorized: () => {
        unauthorized += 1;
      },
      onStatus: () => {},
      onState: () => {},
      fetch: (async () => {
        calls += 1;
        return new Response("{}", { status: 401 });
      }) as unknown as typeof fetch,
    });
    expect({ unauthorized, calls }).toEqual({ unauthorized: 1, calls: 1 });
  });

  it("reports live updates as unavailable when the feature is off or the request is invalid, without retrying", async () => {
    for (const status of [404, 400]) {
      const seen: LiveStatus[] = [];
      let calls = 0;
      await runLive({
        ...base,
        signal: new AbortController().signal,
        getToken: () => "t",
        onUnauthorized: () => {},
        onStatus: (s) => seen.push(s),
        onState: () => {},
        fetch: (async () => {
          calls += 1;
          return new Response("{}", { status });
        }) as unknown as typeof fetch,
      });
      expect(seen.at(-1)).toBe("unavailable");
      expect(calls).toBe(1);
    }
  });
});
