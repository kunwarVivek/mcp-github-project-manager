import type { Project } from "../../../src/domain/types";
import type { ApiClient } from "./api";
import type { ViewId } from "./roles";
import { correctedHash } from "./routes";

/** The hash query parameter that carries the selected project (`#/exec?project=PVT_x`). */
export const PROJECT_PARAM = "project";

function split(hash: string): { path: string; params: URLSearchParams } {
  const body = hash.replace(/^#/, "");
  const at = body.indexOf("?");
  return at === -1
    ? { path: body, params: new URLSearchParams() }
    : { path: body.slice(0, at), params: new URLSearchParams(body.slice(at + 1)) };
}

/** The project the address bar names, if any. */
export function projectFromHash(hash: string): string | undefined {
  const value = split(hash).params.get(PROJECT_PARAM);
  return value === null || value === "" ? undefined : value;
}

/**
 * The hash with the project set (or removed when undefined). Other query parameters and the path
 * are kept; a hash that already says the same thing is returned unchanged.
 */
export function withProject(hash: string, projectId: string | undefined): string {
  const { path, params } = split(hash);
  if (projectId === undefined) {
    if (!params.has(PROJECT_PARAM)) return hash;
    params.delete(PROJECT_PARAM);
  } else {
    params.set(PROJECT_PARAM, projectId);
  }
  const query = params.toString();
  return `#${path}${query === "" ? "" : `?${query}`}`;
}

/**
 * The project every read is scoped to: the URL's, else the one picked earlier in this session
 * (`sticky`, so plain role links keep it). Undefined means the server's default project.
 */
export function selectedProject(
  hash: string,
  sticky: string | undefined,
  defaultProjectId: string | null
): string | undefined {
  const chosen = projectFromHash(hash) ?? sticky;
  return chosen === undefined || chosen === defaultProjectId ? undefined : chosen;
}

/** Adds `projectId` to an API path unless it is unset or the path already names one. */
export function scopedPath(path: string, projectId: string | undefined): string {
  if (projectId === undefined) return path;
  const at = path.indexOf("?");
  const params = new URLSearchParams(at === -1 ? "" : path.slice(at + 1));
  if (params.has("projectId")) return path;
  params.set("projectId", projectId);
  return `${at === -1 ? path : path.slice(0, at)}?${params}`;
}

/** An API client whose every request is about `projectId`; the same client when it is unset. */
export function scopeApi(api: ApiClient, projectId: string | undefined): ApiClient {
  if (projectId === undefined) return api;
  return {
    get: (path, signal) => api.get(scopedPath(path, projectId), signal),
    post: (path, body, signal) => api.post(scopedPath(path, projectId), body, signal),
    delete: (path, signal) => api.delete(scopedPath(path, projectId), signal),
  };
}

export interface ProjectOption {
  id: string;
  label: string;
  isDefault: boolean;
}

/**
 * What the switcher lists: the server's projects (closed ones marked), the default flagged, and
 * the selected project kept even when the list does not contain it (a deep link to a project the
 * first page missed). The default comes first when it is known; the rest keep the server order.
 */
export function projectOptions(
  projects: readonly Pick<Project, "id" | "title" | "closed">[] | undefined,
  defaultProjectId: string | null,
  selected: string | undefined
): ProjectOption[] {
  const options: ProjectOption[] = (projects ?? []).map((project) => ({
    id: project.id,
    label: project.closed ? `${project.title} (closed)` : project.title,
    isDefault: project.id === defaultProjectId,
  }));
  const wanted = selected ?? defaultProjectId;
  if (wanted !== null && !options.some((option) => option.id === wanted)) {
    options.push({ id: wanted, label: wanted, isDefault: wanted === defaultProjectId });
  }
  return options
    .map((option, index) => ({ option, index }))
    .sort((a, b) => Number(b.option.isDefault) - Number(a.option.isDefault) || a.index - b.index)
    .map(({ option }) => option);
}

/**
 * The hash to rewrite the address bar to so it names what is shown: a corrected route, and the
 * selected project (or none for the default). Undefined when it already does.
 */
export function addressFor(
  hash: string,
  views: readonly ViewId[],
  projectId: string | undefined
): string | undefined {
  const base = correctedHash(hash, views) ?? hash;
  const target = withProject(base, projectId);
  return target === hash ? undefined : target;
}
