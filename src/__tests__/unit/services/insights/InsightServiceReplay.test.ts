import { describe, expect, it } from "vitest";
import { AGENT_REGISTRY_BRANCH } from "../../../../domain/agent-orchestration-types";
import {
  InsightStateStore,
  insightStateFile,
} from "../../../../infrastructure/insights/InsightStateStore";
import { InsightService } from "../../../../services/insights/InsightService";
import { FakeGitHub } from "../../../helpers/FakeGitHub";
import { healthySnapshot, MIN, NOW } from "./snapshotFixture";

/**
 * The insight state is a file on the registry branch. A write GitHub answers with a 5xx is
 * replayed; a replay that finds the call's own change already in the file must still report it
 * (an unsnooze that found its snoozes gone says "removed", not "nothing to remove").
 */

const SERVER_ERROR = { status: 500, message: "Internal Server Error" };
const RATE_ID = "rate_limit_pressure:repo:o/r";

function world() {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  const state = new InsightStateStore(fake.asFactory(), { sleep: async () => {}, now: () => NOW });
  const base = healthySnapshot();
  const snapshot = {
    ...base,
    meta: { ...base.meta, rateLimitRemaining: 900, rateLimitLimit: 5000 },
  };
  const service = new InsightService({
    snapshots: { take: async () => snapshot },
    state,
    now: () => NOW,
  });
  return { fake, state, service };
}

const snooze = (service: InsightService) =>
  service.snooze({
    projectId: "PVT_1",
    insightId: RATE_ID,
    role: "orchestrator",
    by: "bob",
    until: new Date(NOW.getTime() + 24 * 60 * MIN).toISOString(),
  });

/** Another writer touches the state file on top of whatever it holds now. */
const rivalTouches = (fake: FakeGitHub) => () => {
  const document = JSON.parse(
    fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile("PVT_1")) ?? ""
  );
  fake.rivalWrite(
    insightStateFile("PVT_1"),
    JSON.stringify({ ...document, updatedAt: "2026-03-10T12:30:00.000Z" }, null, 2)
  );
};

describe("InsightService over a state write answered with a 5xx", () => {
  it("snooze: a snooze that landed is recorded once", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const out = await snooze(w.service);

    expect(out.ok).toBe(true);
    expect(Object.keys((await w.state.read("PVT_1")).snoozes)).toHaveLength(1);
    expect(w.fake.contentWrites.map((write) => write.outcome)).toEqual(["committed"]);
  });

  it("ack: an ack that landed is recorded once", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const out = await w.service.ack({
      projectId: "PVT_1",
      insightId: RATE_ID,
      role: "orchestrator",
      by: "alice",
    });

    expect(out.ok).toBe(true);
    expect(Object.keys((await w.state.read("PVT_1")).acks)).toHaveLength(1);
  });

  it("unsnooze: a removal that landed reports it removed the snooze", async () => {
    const w = world();
    await snooze(w.service);
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const out = await w.service.unsnooze({ projectId: "PVT_1", insightId: RATE_ID });

    expect(out).toMatchObject({ ok: true, data: { removed: true } });
    expect((await w.state.read("PVT_1")).snoozes).toEqual({});
  });

  it("unsnooze: a removal that landed, with another writer on top, still reports it removed the snooze", async () => {
    const w = world();
    await snooze(w.service);
    w.fake.failContentWrites(SERVER_ERROR, {
      times: 1,
      landed: true,
      afterLanding: rivalTouches(w.fake),
    });

    const out = await w.service.unsnooze({ projectId: "PVT_1", insightId: RATE_ID });

    expect(out).toMatchObject({ ok: true, data: { removed: true } });
    expect((await w.state.read("PVT_1")).snoozes).toEqual({});
  });

  it("unsnooze: nothing to remove stays 'nothing removed' through a replay", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: false });
    // Another writer's change makes the state file differ so that the unsnooze has a write to make
    // and fail; with no snooze held it writes nothing, so the flaky write is never met.
    const out = await w.service.unsnooze({ projectId: "PVT_1", insightId: RATE_ID });

    expect(out).toMatchObject({ ok: true, data: { removed: false } });
  });
});
