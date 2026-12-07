import { applyPatch, type PatchOp } from "./jsonpatch";
import { readSse } from "./sse";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "unavailable";

export interface AguiEvent {
  type: string;
  [key: string]: unknown;
}

export interface LiveStep {
  /** The document after the event (unchanged when the event carries no state). */
  state: unknown;
  /** True when the event replaced or patched the state. */
  changed: boolean;
  /** Set when the run ended: the stream must be reopened. */
  ended?: "finished" | "error";
  error?: string;
}

/**
 * Folds one AG-UI event into the dashboard state. A STATE_DELTA that cannot be
 * applied (no snapshot yet, or a patch that does not fit) ends the run so the
 * caller reconnects and receives a fresh snapshot: a half-patched state is
 * never shown.
 */
export function applyAguiEvent(state: unknown, event: AguiEvent): LiveStep {
  switch (event.type) {
    case "STATE_SNAPSHOT":
      return { state: event.snapshot, changed: true };
    case "STATE_DELTA": {
      if (state === undefined)
        return { state, changed: false, ended: "error", error: "delta before snapshot" };
      try {
        return { state: applyPatch(state, event.delta as PatchOp[]), changed: true };
      } catch (error) {
        return {
          state,
          changed: false,
          ended: "error",
          error: error instanceof Error ? error.message : "bad delta",
        };
      }
    }
    case "RUN_FINISHED":
      return { state, changed: false, ended: "finished" };
    case "RUN_ERROR":
      return { state, changed: false, ended: "error", error: String(event.message ?? "run error") };
    default:
      return { state, changed: false };
  }
}

export interface LiveOptions {
  getToken(): string | undefined;
  onState(state: unknown): void;
  onStatus(status: LiveStatus): void;
  onUnauthorized(): void;
  signal: AbortSignal;
  threadId: string;
  forwardedProps?: Record<string, unknown>;
  url?: string;
  fetch?: typeof fetch;
  /** Delay before reconnect attempt n (0-based). */
  backoffMs?(attempt: number): number;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

const defaultBackoff = (attempt: number): number => Math.min(30_000, 1_000 * 2 ** attempt);

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

/**
 * Opens POST /agui and keeps it open, reconnecting with backoff, until the signal
 * aborts. 401 stops and asks for a token; 404 means the server has the feature off.
 */
export async function runLive(options: LiveOptions): Promise<void> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const backoff = options.backoffMs ?? defaultBackoff;
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  let state: unknown;
  options.onStatus("connecting");

  while (!options.signal.aborted) {
    try {
      const token = options.getToken();
      const response = await doFetch(options.url ?? "/agui", {
        method: "POST",
        signal: options.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          threadId: options.threadId,
          runId: crypto.randomUUID(),
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: options.forwardedProps ?? {},
        }),
      });
      if (response.status === 401) return options.onUnauthorized();
      // 404: the feature is off. Other 4xx (except timeout/throttle): the request itself is
      // wrong (no project, bad role); retrying the same request cannot help.
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      ) {
        return options.onStatus("unavailable");
      }
      if (!response.ok || response.body === null) throw new Error(`agui ${response.status}`);

      state = undefined;
      for await (const message of readSse(response.body)) {
        const step = applyAguiEvent(state, JSON.parse(message.data) as AguiEvent);
        state = step.state;
        if (step.changed) {
          attempt = 0;
          options.onStatus("live");
          options.onState(state);
        }
        if (step.ended !== undefined) break;
      }
    } catch {
      if (options.signal.aborted) return;
    }
    if (options.signal.aborted) return;
    options.onStatus("reconnecting");
    await sleep(backoff(attempt++), options.signal);
  }
}
