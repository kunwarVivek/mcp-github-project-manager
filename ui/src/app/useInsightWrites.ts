import { useCallback, useState } from "react";
import type { InsightRole } from "../../../src/domain/insights";
import { writeDisabledReason } from "../lib/ack";
import { ApiError } from "../lib/api";
import { ackInsight, snoozeInsight, unsnoozeInsight } from "../lib/endpoints";
import { useApiContext, useDashboard } from "./context";
import { usePolicy } from "./data";

/**
 * Ack, snooze and unsnooze for insights: the dashboard's only writes (audited under the viewer).
 * `onChanged` runs after a write lands so the caller can reload what it shows.
 */
export function useInsightWrites(onChanged: () => void) {
  const { api } = useApiContext();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const run = useCallback(
    async (write: () => Promise<unknown>) => {
      setBusy(true);
      setError(undefined);
      try {
        await write();
        onChanged();
      } catch (failure) {
        setError(failure instanceof ApiError ? failure.message : "The change was not saved.");
      } finally {
        setBusy(false);
      }
    },
    [onChanged]
  );

  return {
    busy,
    error,
    ack: (insightId: string, role: InsightRole, ttlHours: number) =>
      run(() => ackInsight(api, insightId, { role, ttlHours })),
    snooze: (insightId: string, role: InsightRole, until: string) =>
      run(() => snoozeInsight(api, insightId, { role, until })),
    unsnooze: (insightId: string, role: InsightRole) =>
      run(() => unsnoozeInsight(api, insightId, role)),
  };
}

/** Why writes are off for this viewer (read-only server or unidentified viewers), or undefined. */
export function useWriteGate(): string | undefined {
  const { meta } = useDashboard();
  const policy = usePolicy();
  return writeDisabledReason({
    authMode: meta.authMode,
    readOnly: policy.data?.actions.readOnly,
  });
}
