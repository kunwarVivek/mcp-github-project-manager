import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { snoozeUntil, writeDisabledReason } from "../../../../ui/src/lib/ack";
import { createApiClient } from "../../../../ui/src/lib/api";
import { decisionModel } from "../../../../ui/src/lib/decision";
import { ackInsight, unsnoozeInsight } from "../../../../ui/src/lib/endpoints";
import { boundGroup } from "../../../../ui/src/lib/grouping";
import { sparklineGeometry } from "../../../../ui/src/lib/sparkline";
import { describeDelta } from "../../../../ui/src/lib/trend";
import {
  AckSnoozeControl,
  DecisionCard,
  FilterBar,
  GroupedList,
  KeyValueList,
  Sparkline,
  Timeline,
  TrendDelta,
} from "../../../../ui/src/molecules";

const NOW = new Date("2026-12-16T12:00:00Z");

describe("describeDelta", () => {
  it("judges direction by what is good for the metric", () => {
    expect(describeDelta("Throughput", 3, "up")).toMatchObject({ tone: "good", text: "+3" });
    expect(describeDelta("Slip", 2, "down")).toMatchObject({ tone: "bad", text: "+2" });
    expect(describeDelta("Slip", -2, "down")).toMatchObject({ tone: "good", text: "\u22122" });
    expect(describeDelta("Open", -1.5, "up").tone).toBe("bad");
  });

  it("calls a change that rounds away flat, and says better/worse in words", () => {
    expect(describeDelta("Open", 0.04, "down")).toMatchObject({
      direction: "flat",
      tone: "neutral",
    });
    expect(describeDelta("Cycle time", 4, "down").sentence).toBe("Cycle time rose by 4, worse");
  });

  it("renders an unknown delta as no comparison, not as zero", () => {
    const html = renderToStaticMarkup(
      createElement(TrendDelta, { label: "Throughput", delta: undefined, goodWhen: "up" })
    );
    expect(html).toContain("no comparison yet");
    expect(html).not.toContain("+0");
  });
});

describe("sparkline", () => {
  it("puts larger values higher and ignores non-finite values", () => {
    const g = sparklineGeometry([1, Number.NaN, 3], 100, 20, 0);
    expect(g.count).toBe(2);
    expect(g.path).toBe("M0 20 L100 0");
  });

  it("draws a flat series centred and a single value as a dot", () => {
    expect(sparklineGeometry([5, 5, 5], 100, 20, 0).path).toBe("M0 10 L50 10 L100 10");
    expect(sparklineGeometry([5], 100, 20, 0).last).toEqual({ x: 50, y: 10 });
    expect(sparklineGeometry([], 100, 20).path).toBe("");
  });

  it("labels itself with its range so the number is not only in the shape", () => {
    const html = renderToStaticMarkup(
      createElement(Sparkline, { values: [2, 4, 9], label: "Open items" })
    );
    expect(html).toContain('role="img"');
    expect(html).toContain("Open items: from 2 to 9 over 3 points");
    expect(
      renderToStaticMarkup(createElement(Sparkline, { values: [], label: "Open items" }))
    ).toContain("Open items: no data");
  });
});

describe("grouped list", () => {
  it("bounds a group and reports hidden and unloaded items separately", () => {
    const items = [1, 2, 3, 4, 5, 6, 7];
    expect(boundGroup(items, 5, { total: 12 })).toEqual({
      visible: [1, 2, 3, 4, 5],
      hidden: 2,
      unloaded: 5,
      count: 12,
    });
    expect(boundGroup(items, 5, { expanded: true }).visible).toHaveLength(7);
    expect(boundGroup(items, 10)).toMatchObject({ hidden: 0, unloaded: 0, count: 7 });
  });

  it("prints group counts and an N more control, and omits empty groups", () => {
    const html = renderToStaticMarkup(
      createElement(GroupedList<string>, {
        groups: [
          { key: "a", title: "Blocked", items: ["x1", "x2", "x3"] },
          { key: "b", title: "Idle", items: [] },
        ],
        limit: 2,
        itemKey: (s: string) => s,
        renderItem: (s: string) => s,
      })
    );
    expect(html).toContain("Blocked");
    expect(html).toContain("1 more");
    expect(html).not.toContain("x3");
    expect(html).not.toContain("Idle");
  });

  it("says so when every group is empty", () => {
    const html = renderToStaticMarkup(
      createElement(GroupedList<string>, {
        groups: [{ key: "a", title: "A", items: [] }],
        itemKey: (s: string) => s,
        renderItem: (s: string) => s,
        empty: "All clear.",
      })
    );
    expect(html).toContain("All clear.");
  });
});

describe("decision card", () => {
  const decision = {
    question: "Cut scope or slip the date?",
    options: [
      {
        label: "Cut scope",
        consequence: "Drops 3 items from v2.",
        next: {
          tool: "manage_issues",
          args: { action: "update", issueNumber: 4 },
          effect: "write" as const,
          reason: "Move out of v2",
        },
      },
      { label: "Slip", consequence: "Ships 6 days late." },
    ],
    decideBy: "2026-12-15T00:00:00Z",
    owner: { login: "maria", role: "pm" as const },
  };

  it("flags an overdue deadline and names the owner", () => {
    const model = decisionModel(decision, NOW);
    expect(model.deadline?.overdue).toBe(true);
    expect(model.owner).toBe("@maria (pm)");
    expect(model.options[0]?.call?.text).toContain('"name": "manage_issues"');
    expect(model.options[1]?.call).toBeUndefined();
  });

  it("renders the question, each consequence and the copyable call", () => {
    const html = renderToStaticMarkup(createElement(DecisionCard, { decision, now: NOW }));
    expect(html).toContain("Cut scope or slip the date?");
    expect(html).toContain("Ships 6 days late.");
    expect(html).toContain("Overdue");
    expect(html).toContain("Copy call");
  });
});

describe("ack and snooze", () => {
  const noop = () => undefined;
  const render = (props: Record<string, unknown>) =>
    renderToStaticMarkup(
      createElement(AckSnoozeControl, {
        now: NOW,
        onAck: noop,
        onSnooze: noop,
        onUnsnooze: noop,
        ...props,
      })
    );

  it("disables every control and says why when writes are off", () => {
    const html = render({ disabledReason: "The server is in read-only mode." });
    expect(html).toContain("The server is in read-only mode.");
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(2);
    expect(html).toContain("aria-describedby");
  });

  it("offers unsnooze for a snoozed insight and no second snooze", () => {
    const html = render({ snooze: { by: "maria", until: "2026-12-18T12:00:00Z" } });
    expect(html).toContain("Unsnooze");
    expect(html).not.toContain(">Snooze<");
    expect(html).toContain("Acknowledge");
  });

  it("computes the snooze end from now and explains refused writes", () => {
    expect(snoozeUntil(NOW, 24)).toBe("2026-12-17T12:00:00.000Z");
    expect(writeDisabledReason({ readOnly: true })).toMatch(/read-only/);
    expect(writeDisabledReason({ authMode: "none" })).toMatch(/identify viewers/);
    expect(writeDisabledReason({ authMode: "shared-token" })).toBeUndefined();
  });

  it("sends ack, snooze removal and errors the way the API expects", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    const api = createApiClient({
      getToken: () => "t",
      onUnauthorized: vi.fn(),
      fetch: fetchMock as never,
    });
    await ackInsight(api, "a:b/1", { role: "pm", ttlHours: 24 });
    await unsnoozeInsight(api, "a:b/1", "pm");
    const [ack, unsnooze] = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(ack?.[0]).toBe("/api/v1/attention/a%3Ab%2F1/ack");
    expect(ack?.[1].method).toBe("POST");
    expect(ack?.[1].body).toBe(JSON.stringify({ role: "pm", ttlHours: 24 }));
    expect(unsnooze?.[0]).toBe("/api/v1/attention/a%3Ab%2F1/snooze?role=pm");
    expect(unsnooze?.[1].method).toBe("DELETE");
    expect(unsnooze?.[1].body).toBeUndefined();

    const refused = createApiClient({
      getToken: () => "t",
      onUnauthorized: vi.fn(),
      fetch: (async () =>
        new Response(JSON.stringify({ error: "PolicyDenied" }), { status: 403 })) as never,
    });
    await expect(ackInsight(refused, "x", { role: "pm" })).rejects.toEqual(
      expect.objectContaining({ status: 403, message: "PolicyDenied" })
    );
  });
});

describe("filter bar, key/value list, timeline", () => {
  it("shows a reset only while a filter is on", () => {
    const filter = {
      id: "sev",
      label: "Severity",
      options: [{ value: "high", label: "High" }],
      value: undefined as string | undefined,
    };
    const props = { label: "Filter insights", onChange: () => undefined, onReset: () => undefined };
    expect(
      renderToStaticMarkup(createElement(FilterBar, { ...props, filters: [filter] }))
    ).not.toContain("Clear");
    const on = renderToStaticMarkup(
      createElement(FilterBar, { ...props, filters: [{ ...filter, value: "high" }] })
    );
    expect(on).toContain("Clear filter");
    expect(on).toContain("<label");
  });

  it("drops rows without a value instead of printing undefined", () => {
    const html = renderToStaticMarkup(
      createElement(KeyValueList, {
        items: [
          { label: "Owner", value: "maria" },
          { label: "Due", value: undefined },
          { label: "Note", value: "" },
        ],
      })
    );
    expect(html).toContain("Owner");
    expect(html).not.toContain("Due");
    expect(html).not.toContain("Note");
    expect(renderToStaticMarkup(createElement(KeyValueList, { items: [] }))).toBe("");
  });

  it("renders events in the given order with machine-readable times", () => {
    const html = renderToStaticMarkup(
      createElement(Timeline, {
        now: NOW,
        entries: [
          { id: "1", at: "2026-12-16T11:00:00Z", title: "Merged #4" },
          { id: "2", at: "2026-12-15T12:00:00Z", title: "Blocked #5", tone: "bad" },
        ],
      })
    );
    expect(html.indexOf("Merged #4")).toBeLessThan(html.indexOf("Blocked #5"));
    expect(html).toContain('dateTime="2026-12-16T11:00:00Z"');
    expect(html).toContain("1 h ago");
  });
});
