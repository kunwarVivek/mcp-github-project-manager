import "reflect-metadata";
import { afterEach, describe, expect, it } from "vitest";
import { container } from "../../../../../../container";
import {
  getBriefService,
  getSnapshotService,
} from "../../../../../../infrastructure/tools/compound/shared/services";

describe("one project snapshot service for the whole server", () => {
  afterEach(() => {
    container.reset();
  });

  it("the tool layer reads the same snapshot service and brief service the DI container hands the dashboard", () => {
    const snapshots = { invalidate: () => undefined };
    const briefs = { sprintHealth: () => undefined };
    container.register("ProjectSnapshotService", { useValue: snapshots });
    container.register("BriefService", { useValue: briefs });

    // An invalidation by the AG-UI hub (which resolves from DI) must reach the instance
    // the tools memoize in, or a mutation stays invisible until the TTL ends.
    expect(getSnapshotService()).toBe(container.resolve("ProjectSnapshotService"));
    expect(getBriefService()).toBe(container.resolve("BriefService"));
    expect(getSnapshotService()).toBe(getSnapshotService());
  });
});
