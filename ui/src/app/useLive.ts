import { useEffect, useRef, useState } from "react";
import type { DashboardState } from "../../../src/domain/dashboard/state";
import { type LiveStatus, runLive } from "../lib/live";
import type { UiRole } from "../lib/roles";

interface LiveArgs {
  role: UiRole | undefined;
  projectId: string | null;
  enabled: boolean;
  authEpoch: number;
  getToken(): string | undefined;
  onUnauthorized(): void;
}

/** One AG-UI stream per (role, project); the state it carries is for that role only. */
export function useLive(args: LiveArgs): { status: LiveStatus; state: DashboardState | undefined } {
  const { role, projectId, enabled, authEpoch } = args;
  const [state, setState] = useState<DashboardState | undefined>();
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const callbacks = useRef(args);
  callbacks.current = args;
  const threadId = useRef(crypto.randomUUID());

  // biome-ignore lint/correctness/useExhaustiveDependencies: authEpoch restarts the stream after a new token
  useEffect(() => {
    setState(undefined);
    if (!enabled || role === undefined) {
      setStatus("unavailable");
      return;
    }
    const controller = new AbortController();
    setStatus("connecting");
    void runLive({
      signal: controller.signal,
      threadId: threadId.current,
      forwardedProps: { role, ...(projectId === null ? {} : { projectId }) },
      getToken: () => callbacks.current.getToken(),
      onUnauthorized: () => callbacks.current.onUnauthorized(),
      onStatus: (next) => !controller.signal.aborted && setStatus(next),
      onState: (next) => !controller.signal.aborted && setState(next as DashboardState),
    });
    return () => controller.abort();
  }, [role, projectId, enabled, authEpoch]);

  return { status, state };
}
