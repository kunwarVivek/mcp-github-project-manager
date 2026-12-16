import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardMeta } from "../../../src/domain/dashboard/api";
import { Button, Skeleton } from "../atoms";
import { createApiClient } from "../lib/api";
import { createTokenStore } from "../lib/auth";
import { correctedHash, ROLE_VIEWS, roleFromHash, visibleRoles } from "../lib/roles";
import { TokenPrompt } from "../organisms";
import { RolePage } from "../pages/RolePage";
import { AppShell } from "../templates/AppShell";
import { ApiContext, DashboardContext } from "./context";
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

  const onUnauthorized = useCallback(() => {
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
        <TokenPrompt rejected={prompt === "rejected"} onSubmit={submitToken} />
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
  const meta = useResource<DashboardMeta>("meta", (api, signal) =>
    api.get<DashboardMeta>("/api/v1/meta", signal)
  );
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
  const roles = useMemo(() => visibleRoles(meta.roles), [meta.roles]);
  const hash = useHash();
  const role = roleFromHash(hash, roles);
  // An unknown hash shows the first role; make the address bar say so (no history entry, no reload).
  useEffect(() => {
    const corrected = correctedHash(hash, roles);
    if (corrected !== undefined) window.history.replaceState(null, "", corrected);
  }, [hash, roles]);
  const live = useLive({
    role,
    projectId: meta.projectId,
    enabled: meta.features.agui !== false,
    authEpoch,
    getToken,
    onUnauthorized,
  });

  // Move focus to the page when the role changes (not on first load), and name the tab.
  const mainRef = useRef<HTMLElement>(null);
  const previous = useRef(role);
  useEffect(() => {
    document.title =
      role === undefined ? "Control room" : `${ROLE_VIEWS[role].label} | Control room`;
    if (previous.current !== role) mainRef.current?.focus();
    previous.current = role;
  }, [role]);

  return (
    <DashboardContext.Provider value={{ meta, live }}>
      <AppShell
        project={`${meta.owner}/${meta.repo}`}
        version={meta.version}
        roles={roles}
        current={role}
        live={live.status}
        mainRef={mainRef}
      >
        {role === undefined ? (
          <div className="region region--empty">
            <p className="region__title">No role views are available</p>
            <p className="region__text">
              The server did not list any role this dashboard has a view for.
            </p>
          </div>
        ) : (
          <RolePage key={role} role={role} />
        )}
      </AppShell>
    </DashboardContext.Provider>
  );
}
