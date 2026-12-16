import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, ApiError } from "../lib/api";
import { useApiContext } from "./context";

export interface Resource<T> {
  data: T | undefined;
  error: ApiError | undefined;
  /** True while a request is in flight (including a refresh behind existing data). */
  loading: boolean;
  /** When `data` was last received; drives the "Updated 2 min ago" label. */
  updatedAt: Date | undefined;
  reload(): void;
}

function toApiError(error: unknown): ApiError {
  return error instanceof ApiError
    ? error
    : new ApiError(0, "Unexpected response from the server.");
}

/**
 * Loads data once per `key` and again on `reload()` or `refreshToken` change.
 * Data for an older key is never returned (switching role never shows the
 * previous role's numbers); data for the same key stays visible while it refreshes.
 */
export function useResource<T>(
  key: string,
  load: (api: ApiClient, signal: AbortSignal) => Promise<T>,
  refreshToken: unknown = 0
): Resource<T> {
  const { api, authEpoch, projectId } = useApiContext();
  // A resource is about one project: switching project never shows the previous one's numbers.
  const scopedKey = projectId === undefined ? key : `${projectId}|${key}`;
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T; at?: Date; error?: ApiError }>({
    key: "",
  });
  const [pending, setPending] = useState(true);
  // A token change during the first load is ignored (that load is as fresh as the change);
  // afterwards every change refetches.
  const armed = useRef(false);
  const [appliedToken, setAppliedToken] = useState(refreshToken);
  useEffect(() => {
    if (armed.current) setAppliedToken(refreshToken);
  }, [refreshToken]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `load` is intentionally keyed by `scopedKey`
  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    load(api, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        armed.current = true;
        setState({ key: scopedKey, data, at: new Date() });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          key: scopedKey,
          data: previous.key === scopedKey ? previous.data : undefined,
          at: previous.key === scopedKey ? previous.at : undefined,
          error: toApiError(error),
        }));
      })
      .finally(() => {
        if (!controller.signal.aborted) setPending(false);
      });
    return () => controller.abort();
  }, [api, authEpoch, scopedKey, version, appliedToken]);

  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const current = state.key === scopedKey ? state : undefined;
  return {
    data: current?.data,
    error: current?.error,
    loading: pending,
    updatedAt: current?.at,
    reload,
  };
}

/** Prefers live data when the server pushed some for this view; REST otherwise. */
export function preferLive<T>(rest: Resource<T>, live: T | undefined, liveAt?: Date): Resource<T> {
  if (live === undefined) return rest;
  return {
    data: live,
    error: undefined,
    loading: false,
    updatedAt: liveAt ?? rest.updatedAt,
    reload: rest.reload,
  };
}
