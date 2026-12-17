import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardMeta } from "../../../src/domain/dashboard/api";
import { Button, Skeleton } from "../atoms";
import { createApiClient } from "../lib/api";
import { type AuthChallenge, createTokenStore, parseChallenge } from "../lib/auth";
import { getMeta } from "../lib/endpoints";
import {
  addressFor,
  projectFromHash,
  projectOptions,
  scopeApi,
  selectedProject,
  withProject,
} from "../lib/project";
import { isUiRole, visibleViews } from "../lib/roles";
import { hrefFor, isViewRoute, resolveRoute, routeTitle } from "../lib/routes";
import { ProjectSwitcher, TokenPrompt } from "../organisms";
import { Page } from "../pages/Page";
import { AppShell } from "../templates/AppShell";
import { ApiContext, DashboardContext, useApiContext } from "./context";
import { useProjects } from "./data";
import { useLive } from "./useLive";
import { useResource } from "./useResource";

const tokens = createTokenStore(window.sessionStorage);

function useHash(): string {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash;
}

export function App() {
  const tokenRef = useRef<string | undefined>(tokens.get());
  const [prompt, setPrompt] = useState<"none" | "required" | "rejected">("none");
  const [authEpoch, setAuthEpoch] = useState(0);
  const [challenge, setChallenge] = useState<AuthChallenge>({ mode: "token" });

  const onUnauthorized = useCallback((header?: string | null) => {
    if (header !== undefined) setChallenge(parseChallenge(header));
    const hadToken = tokenRef.current !== undefined;
    tokenRef.current = undefined;
    tokens.clear();
    setPrompt(hadToken ? "rejected" : "required");
  }, []);

  const api = useMemo(
    () => createApiClient({ getToken: () => tokenRef.current, onUnauthorized }),
    [onUnauthorized]
  );

  const submitToken = (token: string) => {
    tokenRef.current = token;
    tokens.set(token);
    setPrompt("none");
    setAuthEpoch((epoch) => epoch + 1);
  };

  return (
    <ApiContext.Provider value={{ api, authEpoch }}>
      {prompt !== "none" ? (
        <TokenPrompt
          rejected={prompt === "rejected"}
          challenge={challenge}
          onSubmit={submitToken}
        />
      ) : (
        <Connected
          getToken={() => tokenRef.current}
          onUnauthorized={onUnauthorized}
          authEpoch={authEpoch}
        />
      )}
    </ApiContext.Provider>
  );
}

function Connected({
  getToken,
  onUnauthorized,
  authEpoch,
}: {
  getToken(): string | undefined;
  onUnauthorized(): void;
  authEpoch: number;
}) {
  const meta = useResource<DashboardMeta>("meta", (api, signal) => getMeta(api, signal));
  if (meta.data === undefined) {
    return (
      <main className="gate" id="main">
        {meta.error ? (
          <div className="gate__form" role="alert">
            <h1 className="gate__title">The control room is not reachable</h1>
            <p className="gate__text">{meta.error.message}</p>
            <Button variant="primary" onClick={meta.reload}>
              Try again
            </Button>
          </div>
        ) : (
          <Skeleton lines={4} label="Loading the control room" />
        )}
      </main>
    );
  }
  return (
    <Dashboard
      meta={meta.data}
      getToken={getToken}
      onUnauthorized={onUnauthorized}
      authEpoch={authEpoch}
    />
  );
}

function Dashboard({
  meta,
  getToken,
  onUnauthorized,
  authEpoch,
}: {
  meta: DashboardMeta;
  getToken(): string | undefined;
  onUnauthorized(): void;
  authEpoch: number;
}) {
  const views = useMemo(() => visibleViews(meta.roles), [meta.roles]);
  const hash = useHash();
  const { api } = useApiContext();
  // The project is part of the URL; a plain role link keeps the one picked earlier in the session.
  const [sticky, setSticky] = useState<string | undefined>(() =>
    projectFromHash(window.location.hash)
  );
  const urlProject = projectFromHash(hash);
  useEffect(() => {
    if (urlProject !== undefined) setSticky(urlProject);
  }, [urlProject]);
  const projectId = selectedProject(hash, sticky, meta.projectId);
  const scopedApi = useMemo(() => scopeApi(api, projectId), [api, projectId]);
  const route = resolveRoute(hash, views);
  // An unknown hash shows the first view and the address bar always names the project (no history
  // entry, no reload).
  useEffect(() => {
    const corrected = addressFor(hash, views, projectId);
    if (corrected !== undefined) window.history.replaceState(null, "", corrected);
  }, [hash, views, projectId]);
  const chooseProject = useCallback(
    (next: string) => {
      const explicit = next === meta.projectId ? undefined : next;
      setSticky(explicit);
      window.location.hash = withProject(window.location.hash, explicit);
    },
    [meta.projectId]
  );
  // The live stream is per role; the platform and detail routes keep the first offered role's.
  const firstRole = views.find(isUiRole);
  const role = route !== undefined && isUiRole(route.kind) ? route.kind : firstRole;
  const live = useLive({
    role,
    projectId: projectId ?? meta.projectId,
    enabled: meta.features.agui !== false,
    authEpoch,
    getToken,
    onUnauthorized,
  });

  // Move focus to the page when the route changes (not on first load), and name the tab.
  const mainRef = useRef<HTMLElement>(null);
  const href = route === undefined ? undefined : hrefFor(route);
  const previous = useRef(href);
  useEffect(() => {
    document.title = route === undefined ? "Control room" : `${routeTitle(route)} | Control room`;
    if (previous.current !== href) mainRef.current?.focus();
    previous.current = href;
  }, [route, href]);

  const projects = useProjects();
  const options = useMemo(
    () => projectOptions(projects.data?.items, meta.projectId, projectId),
    [projects.data, meta.projectId, projectId]
  );

  return (
    <ApiContext.Provider value={{ api: scopedApi, authEpoch, projectId }}>
      <DashboardContext.Provider value={{ meta, live }}>
        <AppShell
          project={`${meta.owner}/${meta.repo}`}
          version={meta.version}
          views={views}
          current={route !== undefined && isViewRoute(route) ? route.kind : undefined}
          live={live.status}
          switcher={
            <ProjectSwitcher
              options={options}
              value={projectId}
              onChange={chooseProject}
              failed={projects.error !== undefined}
            />
          }
          mainRef={mainRef}
        >
          {route === undefined ? (
            <div className="region region--empty">
              <p className="region__title">No role views are available</p>
              <p className="region__text">
                The server did not list any role this dashboard has a view for.
              </p>
            </div>
          ) : (
            <Page key={href} route={route} />
          )}
        </AppShell>
      </DashboardContext.Provider>
    </ApiContext.Provider>
  );
}
