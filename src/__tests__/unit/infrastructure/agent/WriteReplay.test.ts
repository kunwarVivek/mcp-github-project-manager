import { afterEach, describe, expect, it, vi } from "vitest";
import { blobSha, RegistryReadGuard } from "../../../../infrastructure/agent/RegistryReadGuard";
import {
  type AttemptedFile,
  MAX_AMBIGUOUS_REPLAYS,
  WriteReplay,
} from "../../../../infrastructure/agent/WriteReplay";

const serverError = (n = 0) =>
  Object.assign(new Error(`Internal Server Error ${n}`), { status: 500 });
const lostRace = Object.assign(new Error("registry.json does not match abc"), { status: 409 });
const forbidden = Object.assign(new Error("Resource not accessible"), { status: 403 });

const registry: AttemptedFile = { path: "registry.json", text: '["a"]', previousSha: "sha-0" };
const claims: AttemptedFile = { path: "claims.json", text: '{"n":1}', previousSha: undefined };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WriteReplay.failed", () => {
  it("surfaces an error that says the write did not happen, as it is", () => {
    const replay = new WriteReplay();

    expect(() => replay.failed(forbidden, [registry], true)).toThrow(forbidden);
    expect(() => replay.failed(lostRace, [registry], true)).toThrow(lostRace);
    expect(replay.maybeLanded).toBe(false);
  });

  it("surfaces an ambiguous error when the loop has no attempt left", () => {
    const replay = new WriteReplay();
    const last = serverError();

    expect(() => replay.failed(last, [registry], false)).toThrow(last);
  });

  it("replays an ambiguous failure MAX_AMBIGUOUS_REPLAYS times, then surfaces the last error unchanged", () => {
    const replay = new WriteReplay();
    expect(replay.maybeLanded).toBe(false);

    for (let n = 0; n < MAX_AMBIGUOUS_REPLAYS; n++) {
      expect(() => replay.failed(serverError(n), [registry], true)).not.toThrow();
      expect(replay.maybeLanded).toBe(true);
    }
    const last = serverError(99);
    expect(() => replay.failed(last, [registry], true)).toThrow(last);
  });
});

describe("WriteReplay.reread", () => {
  it("hands back what the read returned", async () => {
    const replay = new WriteReplay();
    replay.failed(serverError(), [registry], true);

    await expect(replay.reread(async () => "state")).resolves.toBe("state");
  });

  it("surfaces the write's error, which says the write may have landed, when the read fails too", async () => {
    const replay = new WriteReplay();
    const writeError = serverError(1);
    replay.failed(writeError, [registry], true);

    await expect(
      replay.reread(async () => {
        throw Object.assign(new Error("Service Unavailable"), { status: 503 });
      })
    ).rejects.toBe(writeError);
  });
});

describe("WriteReplay.landed", () => {
  /** The blob shas a read found: each file read at the sha git gives its content. */
  const read = (files: Record<string, string>) => (path: string) => {
    const text = files[path];
    return text === undefined ? undefined : blobSha(text);
  };

  it("is false until a write failed ambiguously", () => {
    const replay = new WriteReplay();

    expect(replay.landed(new RegistryReadGuard(), read({ "registry.json": registry.text }))).toBe(
      false
    );
  });

  it("is true only when EVERY file the failed attempt wrote is at the sha of its text", () => {
    const replay = new WriteReplay();
    replay.failed(serverError(), [registry, claims], true);
    const guard = new RegistryReadGuard();

    expect(replay.landed(guard, read({ "registry.json": registry.text }))).toBe(false);
    expect(
      replay.landed(guard, read({ "registry.json": registry.text, "claims.json": '{"n":2}' }))
    ).toBe(false);
    expect(
      replay.landed(guard, read({ "registry.json": '["a","rival"]', "claims.json": claims.text }))
    ).toBe(false);
    expect(
      replay.landed(guard, read({ "registry.json": registry.text, "claims.json": claims.text }))
    ).toBe(true);
  });

  it("stays armed for the rest of the call: a read that lags and then catches up still finds it", () => {
    const replay = new WriteReplay();
    replay.failed(serverError(), [registry], true);
    const guard = new RegistryReadGuard();

    expect(replay.landed(guard, read({ "registry.json": '["before"]' }))).toBe(false);
    expect(replay.landed(guard, read({ "registry.json": registry.text }))).toBe(true);
  });

  it("pins the landing like an answered write, so a read that lags behind it is corrected", () => {
    const replay = new WriteReplay();
    replay.failed(serverError(), [registry], true);
    const guard = new RegistryReadGuard();
    guard.recordHead({ commitSha: "old-head" }, new Map(), undefined);

    expect(replay.landed(guard, read({ "registry.json": registry.text }))).toBe(true);

    // The version the attempt replaced now reads as stale, and the head from before is gone.
    expect(guard.resolve("registry.json", "sha-0")).toEqual({
      sha: blobSha(registry.text),
      text: registry.text,
    });
    expect(guard.knownHead()).toBeUndefined();
  });

  it("pins nothing when it did not land", () => {
    const replay = new WriteReplay();
    replay.failed(serverError(), [registry], true);
    const guard = new RegistryReadGuard();
    guard.recordHead({ commitSha: "old-head" }, new Map(), undefined);

    expect(replay.landed(guard, read({ "registry.json": '["before"]' }))).toBe(false);

    expect(guard.resolve("registry.json", "sha-0")).toBeUndefined();
    expect(guard.knownHead()?.commitSha).toBe("old-head");
  });
});

describe("WriteReplay.pause", () => {
  it("waits once per ambiguous failure, with a window that doubles from 250 ms", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const sleep = vi.fn(async (_ms: number) => {});
    const replay = new WriteReplay();

    await replay.pause(sleep);
    expect(sleep).not.toHaveBeenCalled();

    const waits: number[] = [];
    for (let n = 0; n < MAX_AMBIGUOUS_REPLAYS; n++) {
      replay.failed(serverError(n), [registry], true);
      await replay.pause(sleep);
      await replay.pause(sleep); // owed once: the second is a no-op
      waits.push(sleep.mock.calls.length);
    }

    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500, 1000]);
    expect(waits).toEqual([1, 2, 3]);
  });

  it("jitters inside the window, never below half of it", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const replay = new WriteReplay();
    replay.failed(serverError(), [registry], true);

    vi.spyOn(Math, "random").mockReturnValue(0);
    await replay.pause(sleep);

    expect(sleep).toHaveBeenCalledWith(125);
  });
});
