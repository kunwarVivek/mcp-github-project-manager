import { type BaseEvent, EventType } from "@ag-ui/core";
import type { EventEncoder } from "@ag-ui/encoder";
import { diffJson, type JsonValue } from "../../../domain/dashboard/json-patch";
import type { DashboardState } from "../../../domain/dashboard/state";
import type { InsightRole } from "../../../domain/insights/types";
import type { DashboardStateSource } from "../../../services/dashboard/DashboardStateService";
import { toCloudEvent } from "../../events/EventEnvelope";
import type {
  EventSubscription,
  EventSubscriptionManager,
} from "../../events/EventSubscriptionManager";
import type { ResourceEvent } from "../../events/GitHubWebhookHandler";
import type { ProjectScopeGuard } from "../../github/ProjectScopeGuard";
import type { ILogger } from "../../logger/index";

/** Tunables and collaborators of the AG-UI stream (`AGUI_*` env vars). */
export interface AguiConfig {
  source: DashboardStateSource;
  /** Project used when the client sends no `forwardedProps.projectId`. */
  defaultProjectId?: string;
  /** The project fence; a project outside it is refused before any stream opens. */
  projectScope?: Pick<ProjectScopeGuard, "assertProject">;
  /** A burst of domain events triggers one recomputation per this window. */
  debounceMs: number;
  /** Recompute this often while someone watches, even without events. 0 = events only. */
  refreshMs: number;
  /** SSE comment interval that keeps proxies from closing an idle stream. */
  keepAliveMs: number;
  /** Events held for a slow reader before it is resynchronized with a fresh snapshot. */
  maxQueue: number;
}

type WritableResponse = {
  write(chunk: string): boolean;
  end(): void;
  once(event: "drain", listener: () => void): unknown;
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
};

/**
 * One viewer's SSE response. Writes honour backpressure: while the socket is full,
 * events queue up to `maxQueue`; beyond that the queue is dropped and the viewer is
 * resynchronized with a fresh `STATE_SNAPSHOT` instead of growing memory without bound.
 * Dropped domain events can be recovered from `/events/replay`.
 */
export class AguiConnection {
  private queue: BaseEvent[] = [];
  private blocked = false;
  private resyncNeeded = false;
  private closed = false;

  constructor(
    private readonly res: WritableResponse,
    private readonly encoder: EventEncoder,
    private readonly maxQueue: number,
    private readonly currentState: () => DashboardState | undefined,
    private readonly run: { threadId: string; runId: string }
  ) {}

  /** The closing event of a run that ended because the server is stopping. */
  runFinished(): BaseEvent {
    return { type: EventType.RUN_FINISHED, ...this.run };
  }

  get isOpen(): boolean {
    return !this.closed && !this.res.writableEnded && !this.res.destroyed;
  }

  send(event: BaseEvent): void {
    if (!this.isOpen || this.resyncNeeded) return;
    if (!this.blocked) {
      this.write(event);
      return;
    }
    if (this.queue.length >= this.maxQueue) {
      this.queue = [];
      this.resyncNeeded = true;
      return;
    }
    this.queue.push(event);
  }

  /** SSE comment; skipped while the socket is backed up (the data in flight already proves liveness). */
  comment(text: string): void {
    if (this.isOpen && !this.blocked) this.res.write(`: ${text}\n\n`);
  }

  /** Optionally writes a last event, then ends the response. Idempotent. */
  end(last?: BaseEvent): void {
    if (this.closed) return;
    if (last && this.isOpen) {
      try {
        this.res.write(this.encoder.encodeSSE(last));
      } catch {
        // The peer is gone; ending below is all that is left to do.
      }
    }
    this.closed = true;
    this.queue = [];
    if (!this.res.writableEnded) this.res.end();
  }

  private write(event: BaseEvent): void {
    if (!this.res.write(this.encoder.encodeSSE(event))) {
      this.blocked = true;
      this.res.once("drain", () => this.drain());
    }
  }

  private drain(): void {
    this.blocked = false;
    if (!this.isOpen) return;
    if (this.resyncNeeded) {
      this.resyncNeeded = false;
      this.queue = [];
      const snapshot = this.currentState();
      if (snapshot) this.write({ type: EventType.STATE_SNAPSHOT, snapshot });
      return;
    }
    while (!this.blocked && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) this.write(next);
    }
  }
}

interface Channel {
  key: string;
  projectId: string;
  role: InsightRole;
  /** Last state sent to viewers, JSON-normalized so it diffs and serializes identically. */
  state?: DashboardState;
  /** One computation shared by every viewer of this role and project. */
  ready?: Promise<DashboardState>;
  connections: Set<AguiConnection>;
  /** Joined viewers, including those still waiting for their first snapshot. */
  refs: number;
  timer?: NodeJS.Timeout;
  refreshTimer?: NodeJS.Timeout;
  computing: boolean;
  dirty: boolean;
  disposed: boolean;
}

export interface AguiSession {
  /** The state to open the stream with (the shared channel's latest). */
  state: DashboardState;
  /** Starts delivering deltas and domain events to `connection`; call right after sending the snapshot. */
  connect(connection: AguiConnection): void;
  /** Releases this viewer. Idempotent. */
  leave(): void;
}

function normalize(state: DashboardState): DashboardState {
  return JSON.parse(JSON.stringify(state)) as DashboardState;
}

/**
 * Shares dashboard state across AG-UI viewers: one computation per (role, project),
 * one subscription to the domain-event stream for everyone. Recomputation is
 * debounced; a change is sent as an RFC 6902 patch against the last state.
 * The subscription and every timer exist only while someone is watching.
 */
export class AguiHub {
  private readonly channels = new Map<string, Channel>();
  private readonly clientId = `agui-${Math.random().toString(36).slice(2, 10)}`;
  private subscriptionId?: string;
  private readonly onSseEvent = (payload: {
    subscriptions: EventSubscription[];
    event: ResourceEvent;
  }): void => {
    if (payload.subscriptions.some((s) => s.clientId === this.clientId)) {
      this.handleDomainEvent(payload.event);
    }
  };

  constructor(
    private readonly config: AguiConfig,
    private readonly subscriptions: EventSubscriptionManager,
    private readonly logger: ILogger
  ) {}

  get stats(): { channels: number; connections: number } {
    let connections = 0;
    for (const channel of this.channels.values()) connections += channel.connections.size;
    return { channels: this.channels.size, connections };
  }

  /** Joins the channel for `(projectId, role)`; rejects when its first state cannot be computed. */
  async join(projectId: string, role: InsightRole): Promise<AguiSession> {
    const channel = this.acquire(projectId, role);
    let attached: AguiConnection | undefined;
    let left = false;
    const leave = (): void => {
      if (left) return;
      left = true;
      if (attached) channel.connections.delete(attached);
      this.release(channel);
    };
    try {
      channel.ready ??= this.load(channel);
      const first = await channel.ready;
      return {
        // The memoized first state is stale once a delta was published.
        state: channel.state ?? first,
        connect: (connection) => {
          if (left) return;
          attached = connection;
          channel.connections.add(connection);
        },
        leave,
      };
    } catch (error) {
      leave();
      throw error;
    }
  }

  /** Ends every stream (server stop) with `RUN_FINISHED` and drops all state. */
  close(): void {
    for (const channel of [...this.channels.values()]) {
      for (const connection of channel.connections) connection.end(connection.runFinished());
      channel.connections.clear();
      this.dispose(channel);
    }
  }

  private acquire(projectId: string, role: InsightRole): Channel {
    const key = `${role}\u0000${projectId}`;
    let channel = this.channels.get(key);
    if (!channel) {
      channel = {
        key,
        projectId,
        role,
        connections: new Set(),
        refs: 0,
        computing: false,
        dirty: false,
        disposed: false,
      };
      this.channels.set(key, channel);
      this.ensureSubscribed();
      if (this.config.refreshMs > 0) {
        const created = channel;
        created.refreshTimer = setInterval(() => void this.refresh(created), this.config.refreshMs);
        created.refreshTimer.unref();
      }
    }
    channel.refs++;
    return channel;
  }

  private release(channel: Channel): void {
    channel.refs--;
    if (channel.refs <= 0) this.dispose(channel);
  }

  private dispose(channel: Channel): void {
    if (channel.disposed) return;
    channel.disposed = true;
    clearTimeout(channel.timer);
    clearInterval(channel.refreshTimer);
    if (this.channels.get(channel.key) === channel) this.channels.delete(channel.key);
    if (this.channels.size === 0) this.unsubscribe();
  }

  private ensureSubscribed(): void {
    if (this.subscriptionId) return;
    this.subscriptionId = this.subscriptions.subscribe({
      clientId: this.clientId,
      filters: [],
      transport: "sse",
    });
    this.subscriptions.on("sseEvent", this.onSseEvent);
  }

  private unsubscribe(): void {
    this.subscriptions.off("sseEvent", this.onSseEvent);
    if (this.subscriptionId) this.subscriptions.unsubscribe(this.subscriptionId);
    this.subscriptionId = undefined;
  }

  private async load(channel: Channel): Promise<DashboardState> {
    try {
      const state = normalize(await this.config.source.compute(channel.projectId, channel.role));
      channel.state = state;
      return state;
    } catch (error) {
      // A later viewer retries instead of inheriting the failure.
      channel.ready = undefined;
      throw error;
    }
  }

  private handleDomainEvent(event: ResourceEvent): void {
    const custom: BaseEvent = {
      type: EventType.CUSTOM,
      name: "domain_event",
      value: toCloudEvent(event),
    };
    // The event says something changed on GitHub: the memoized snapshot predates it, so drop it
    // before the debounced recompute, or the viewer would see the old state until the memo expires.
    for (const projectId of new Set([...this.channels.values()].map((c) => c.projectId))) {
      this.config.source.invalidate?.(projectId);
    }
    for (const channel of this.channels.values()) {
      for (const connection of channel.connections) connection.send(custom);
      this.schedule(channel);
    }
  }

  /** Leading-edge window: events arriving while a timer runs share its recomputation. */
  private schedule(channel: Channel): void {
    if (channel.timer || channel.disposed) return;
    channel.timer = setTimeout(() => {
      channel.timer = undefined;
      void this.refresh(channel);
    }, this.config.debounceMs);
    channel.timer.unref();
  }

  private async refresh(channel: Channel): Promise<void> {
    if (channel.computing) {
      channel.dirty = true;
      return;
    }
    channel.computing = true;
    try {
      await channel.ready?.catch(() => undefined);
      do {
        channel.dirty = false;
        if (channel.disposed || !channel.state) return;
        const next = normalize(await this.config.source.compute(channel.projectId, channel.role));
        if (channel.disposed) return;
        this.publish(channel, next);
      } while (channel.dirty);
    } catch (error) {
      this.logger.warn(
        `AG-UI recomputation failed for ${channel.role}/${channel.projectId}; keeping the previous state`,
        error
      );
    } finally {
      channel.computing = false;
    }
  }

  private publish(channel: Channel, next: DashboardState): void {
    const previous = channel.state;
    if (!previous) return;
    // `asOf` moves only with content, so an unchanged recomputation stays silent.
    const unchanged = diffJson(
      previous as unknown as JsonValue,
      { ...next, asOf: previous.asOf } as unknown as JsonValue
    );
    if (unchanged.length === 0) return;
    const delta = diffJson(previous as unknown as JsonValue, next as unknown as JsonValue);
    channel.state = next;
    for (const connection of channel.connections) {
      connection.send({ type: EventType.STATE_DELTA, delta });
    }
  }

  /** Exposes the channel's latest state to a connection that must resynchronize. */
  currentState(projectId: string, role: InsightRole): DashboardState | undefined {
    return this.channels.get(`${role}\u0000${projectId}`)?.state;
  }
}
