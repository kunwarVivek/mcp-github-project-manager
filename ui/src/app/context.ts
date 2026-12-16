import { createContext, useContext } from "react";
import type { DashboardMeta } from "../../../src/domain/dashboard/api";
import type { DashboardState } from "../../../src/domain/dashboard/state";
import type { ApiClient } from "../lib/api";
import type { LiveStatus } from "../lib/live";

export interface ApiContextValue {
  api: ApiClient;
  /** Bumps when a new token is accepted, so every resource refetches. */
  authEpoch: number;
  /** The explicitly selected project every read is scoped to; undefined means the server default. */
  projectId?: string;
}

export const ApiContext = createContext<ApiContextValue | undefined>(undefined);

export function useApiContext(): ApiContextValue {
  const value = useContext(ApiContext);
  if (value === undefined) throw new Error("ApiContext is missing");
  return value;
}

export interface DashboardContextValue {
  meta: DashboardMeta;
  live: { status: LiveStatus; state: DashboardState | undefined; updatedAt: Date | undefined };
}

export const DashboardContext = createContext<DashboardContextValue | undefined>(undefined);

export function useDashboard(): DashboardContextValue {
  const value = useContext(DashboardContext);
  if (value === undefined) throw new Error("DashboardContext is missing");
  return value;
}
