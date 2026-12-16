import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../../ui/src/lib/api";
import {
  addressFor,
  projectFromHash,
  projectOptions,
  scopeApi,
  scopedPath,
  selectedProject,
  withProject,
} from "../../../../ui/src/lib/project";
import { visibleViews } from "../../../../ui/src/lib/roles";

const DEFAULT = "PVT_default";

describe("project in the address bar", () => {
  it("reads and writes the project without touching the route or other parameters", () => {
    expect(projectFromHash("#/exec?project=PVT_x")).toBe("PVT_x");
    expect(projectFromHash("#/exec")).toBeUndefined();
    expect(withProject("#/exec", "PVT_x")).toBe("#/exec?project=PVT_x");
    expect(withProject("#/tasks/4?tab=a&project=PVT_old", "PVT_new")).toBe(
      "#/tasks/4?tab=a&project=PVT_new"
    );
    expect(withProject("#/exec?project=PVT_x", undefined)).toBe("#/exec");
    expect(withProject("#/exec?tab=a&project=PVT_x", undefined)).toBe("#/exec?tab=a");
    expect(withProject("#/exec", undefined)).toBe("#/exec");
  });

  it("takes the URL's project over the session's, and treats the default as no selection", () => {
    expect(selectedProject("#/pm?project=PVT_x", undefined, DEFAULT)).toBe("PVT_x");
    expect(selectedProject("#/pm?project=PVT_x", "PVT_y", DEFAULT)).toBe("PVT_x");
    expect(selectedProject("#/pm", "PVT_y", DEFAULT)).toBe("PVT_y");
    expect(selectedProject("#/pm", undefined, DEFAULT)).toBeUndefined();
    expect(selectedProject(`#/pm?project=${DEFAULT}`, undefined, DEFAULT)).toBeUndefined();
    // A server without a default project still lets one be picked.
    expect(selectedProject("#/pm?project=PVT_x", undefined, null)).toBe("PVT_x");
  });

  it("keeps the project on a plain role link and fixes a bad route in one rewrite", () => {
    const views = visibleViews(["exec", "pm"]);
    expect(addressFor("#/pm", views, "PVT_x")).toBe("#/pm?project=PVT_x");
    expect(addressFor("#/pm?project=PVT_x", views, "PVT_x")).toBeUndefined();
    expect(addressFor("#/bogus?project=PVT_x", views, "PVT_x")).toBe("#/exec?project=PVT_x");
    expect(addressFor(`#/pm?project=${DEFAULT}`, views, undefined)).toBe("#/pm");
    expect(addressFor("#/pm", views, undefined)).toBeUndefined();
  });
});

describe("project-scoped reads", () => {
  it("adds projectId once, and only when a project is selected", () => {
    expect(scopedPath("/api/v1/briefs/trends", undefined)).toBe("/api/v1/briefs/trends");
    expect(scopedPath("/api/v1/briefs/trends", "PVT_x")).toBe(
      "/api/v1/briefs/trends?projectId=PVT_x"
    );
    expect(scopedPath("/api/v1/attention?role=pm", "PVT_x")).toBe(
      "/api/v1/attention?role=pm&projectId=PVT_x"
    );
    expect(scopedPath("/api/v1/attention?projectId=PVT_y", "PVT_x")).toBe(
      "/api/v1/attention?projectId=PVT_y"
    );
  });

  it("scopes reads and writes alike, and leaves the default client alone", async () => {
    const api: ApiClient = {
      get: vi.fn(async () => ({})) as never,
      post: vi.fn(async () => ({})) as never,
      delete: vi.fn(async () => ({})) as never,
    };
    expect(scopeApi(api, undefined)).toBe(api);
    const scoped = scopeApi(api, "PVT_x");
    await scoped.get("/api/v1/briefs/exec_summary");
    await scoped.post("/api/v1/attention/i1/ack", { role: "exec" });
    await scoped.delete("/api/v1/attention/i1/snooze?role=exec");
    expect(api.get).toHaveBeenCalledWith("/api/v1/briefs/exec_summary?projectId=PVT_x", undefined);
    expect(api.post).toHaveBeenCalledWith(
      "/api/v1/attention/i1/ack?projectId=PVT_x",
      { role: "exec" },
      undefined
    );
    expect(api.delete).toHaveBeenCalledWith(
      "/api/v1/attention/i1/snooze?role=exec&projectId=PVT_x",
      undefined
    );
  });
});

describe("switcher options", () => {
  const projects = [
    { id: "PVT_a", title: "Alpha", closed: false },
    { id: DEFAULT, title: "Main", closed: false },
    { id: "PVT_z", title: "Old", closed: true },
  ];

  it("lists the default first, marks closed projects, keeps the server order otherwise", () => {
    expect(projectOptions(projects, DEFAULT, undefined)).toEqual([
      { id: DEFAULT, label: "Main", isDefault: true },
      { id: "PVT_a", label: "Alpha", isDefault: false },
      { id: "PVT_z", label: "Old (closed)", isDefault: false },
    ]);
  });

  it("keeps a deep-linked project the list does not contain, so the control never lies", () => {
    const options = projectOptions(projects, DEFAULT, "PVT_missing");
    expect(options.map((o) => o.id)).toContain("PVT_missing");
    expect(projectOptions(undefined, DEFAULT, undefined)).toEqual([
      { id: DEFAULT, label: DEFAULT, isDefault: true },
    ]);
    expect(projectOptions(undefined, null, undefined)).toEqual([]);
  });
});
