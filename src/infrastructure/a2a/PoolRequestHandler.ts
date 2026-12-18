import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  type AgentCard,
  type Artifact,
  type CancelTaskRequest,
  type DeleteTaskPushNotificationConfigRequest,
  type GetExtendedAgentCardRequest,
  type GetTaskPushNotificationConfigRequest,
  type GetTaskRequest,
  type ListTaskPushNotificationConfigsRequest,
  type ListTaskPushNotificationConfigsResponse,
  type ListTasksRequest,
  type ListTasksResponse,
  type Message,
  type Part,
  Role,
  type SendMessageRequest,
  type StreamResponse,
  type SubscribeToTaskRequest,
  type Task,
  type TaskPushNotificationConfig,
  TaskState,
} from "@a2a-js/sdk";
import {
  ContentTypeNotSupportedError,
  ExtendedAgentCardNotConfiguredError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotCancelableError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import type { ActionEffect } from "../../domain/contract/actions";
import type { DomainEvent } from "../../domain/events/DomainEvent";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import { type ActionPolicy, actionDenialReason } from "../../domain/policy";
import {
  type A2ATaskPool,
  InvalidPageTokenError,
  PoolContextMismatchError,
  type PoolTask,
  PoolTaskNotCancelableError,
  PoolTaskNotFoundError,
  PoolTaskTerminalError,
  parsePoolTaskId,
} from "../../services/a2a/A2ATaskPool";
import { isTerminalPoolState, type PoolTaskState } from "../../services/a2a/pool-task-state";
import type { MutationAuditLog } from "../observability/MutationAuditLog";

/** `ServerCallContext.state` key holding the AbortSignal that ends a stream (client gone or credential expired). */
export const A2A_ABORT_SIGNAL_KEY = "abortSignal";

const STATE_TO_A2A: Record<PoolTaskState, TaskState> = {
  submitted: TaskState.TASK_STATE_SUBMITTED,
  working: TaskState.TASK_STATE_WORKING,
  input_required: TaskState.TASK_STATE_INPUT_REQUIRED,
  completed: TaskState.TASK_STATE_COMPLETED,
  canceled: TaskState.TASK_STATE_CANCELED,
  rejected: TaskState.TASK_STATE_REJECTED,
};

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_TITLE_LENGTH = 120;
/** GitHub caps an issue body at 65,536 characters; leave room for the footer the pool appends. */
const MAX_BODY_LENGTH = 60_000;
const CONTEXT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** Without a domain event (another process, a human closing the issue) a stream re-reads this often. */
export const DEFAULT_STREAM_POLL_MS = 30_000;

/** Pseudo-tool name under which A2A writes are policed and audited (`a2a.send_message`, `a2a.*`). */
export const A2A_TOOL = "a2a";

/** Policy table of the pseudo-tool: each A2A write action and its effect (see `guardedWrite` callers). */
export const A2A_ACTION_EFFECTS: Readonly<Record<string, ActionEffect>> = {
  send_message: "write",
  cancel_task: "destructive",
};

export interface PoolRequestHandlerOptions {
  /** `MCP_READ_ONLY` / `MCP_DENY_ACTIONS`, read per call like the tool dispatcher and the dashboard. */
  actionPolicy: () => ActionPolicy;
  /** Every pool write, and every refusal of one, is recorded here. */
  audit: Pick<MutationAuditLog, "trackMutation">;
  /** Re-read cadence of an open stream when no event arrives. */
  streamPollMs?: number;
}

function textPart(text: string): Part {
  return {
    content: { $case: "text", value: text },
    metadata: undefined,
    filename: "",
    mediaType: "text/plain",
  };
}

function agentMessage(task: PoolTask, text: string): Message {
  return {
    messageId: randomUUID(),
    contextId: task.contextId,
    taskId: String(task.number),
    role: Role.ROLE_AGENT,
    parts: [textPart(text)],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

function toArtifact(artifact: PoolTask["artifacts"][number]): Artifact {
  const parts: Part[] = [
    {
      content: { $case: "url", value: artifact.url },
      metadata: undefined,
      filename: "",
      mediaType: "text/html",
    },
  ];
  if (artifact.data) {
    parts.push({
      content: { $case: "data", value: artifact.data },
      metadata: undefined,
      filename: "",
      mediaType: "application/json",
    });
  }
  return {
    artifactId: artifact.id,
    name: artifact.name,
    description: artifact.description ?? "",
    parts,
    metadata: undefined,
    extensions: [],
  };
}

function toStatus(task: PoolTask) {
  return {
    state: STATE_TO_A2A[task.state],
    message: task.statusMessage ? agentMessage(task, task.statusMessage) : undefined,
    timestamp: task.updatedAt,
  };
}

/** The pool item as an A2A Task: id = issue number, history is not kept (GitHub holds the conversation). */
export function toA2ATask(task: PoolTask): Task {
  return {
    id: String(task.number),
    contextId: task.contextId,
    status: toStatus(task),
    artifacts: task.artifacts.map(toArtifact),
    history: [],
    metadata: {
      issueUrl: task.url,
      title: task.title,
      ...(task.claimedBy ? { claimedBy: task.claimedBy } : {}),
      ...(task.boardStatus ? { boardStatus: task.boardStatus } : {}),
    },
  };
}

function taskId(raw: string): number {
  const number = parsePoolTaskId(raw);
  if (number === undefined) {
    throw new RequestMalformedError(
      `Invalid task id "${raw}": a task id is the GitHub issue number as a digit string, e.g. "42".`
    );
  }
  return number;
}

/** What a message says, as a task: first line = title, the parts = description. */
function messageToTaskInput(message: Message, metadata: SendMessageRequest["metadata"]) {
  const blocks: string[] = [];
  let firstText: string | undefined;
  for (const part of message.parts) {
    switch (part.content?.$case) {
      case "text":
        firstText ??= part.content.value;
        blocks.push(part.content.value);
        break;
      case "data":
        blocks.push(`\`\`\`json\n${JSON.stringify(part.content.value, null, 2)}\n\`\`\``);
        break;
      case "url":
        blocks.push(`- ${part.filename ? `${part.filename}: ` : ""}${part.content.value}`);
        break;
      default:
        throw new ContentTypeNotSupportedError(
          "Only text, data and url message parts are supported; inline file content (raw) is not."
        );
    }
  }
  const explicitTitle = typeof metadata?.title === "string" ? metadata.title.trim() : "";
  const firstLine =
    firstText
      ?.split("\n")
      .find((line) => line.trim())
      ?.trim() ?? "";
  const title = explicitTitle || firstLine;
  if (!title) {
    throw new RequestMalformedError(
      "The message needs a text part: its first line is the task title."
    );
  }
  const body = blocks.join("\n\n");
  if (body.length > MAX_BODY_LENGTH) {
    throw new RequestMalformedError(
      `The message is too long: at most ${MAX_BODY_LENGTH} characters.`
    );
  }
  return {
    title: title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1)}…` : title,
    body,
    text: blocks.join("\n\n"),
  };
}

/** Wakes a stream when something may have changed on one task. */
class TaskChangeSignal {
  private pending = false;
  private wake?: () => void;

  constructor(private readonly release: () => void) {}

  notify(): void {
    this.pending = true;
    this.wake?.();
  }

  /** Resolves on a notification, after `timeoutMs`, or when `signal` aborts. */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.pending || signal?.aborted) {
      this.pending = false;
      return Promise.resolve();
    }
    // tsconfig's lib predates Promise.withResolvers, so the executor form is required here.
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        this.wake = undefined;
        this.pending = false;
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      this.wake = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  close(): void {
    this.release();
  }
}

function mapPoolError(error: unknown): never {
  if (error instanceof PoolTaskNotFoundError) throw new TaskNotFoundError(error.message);
  if (error instanceof PoolTaskNotCancelableError) throw new TaskNotCancelableError(error.message);
  if (error instanceof PoolTaskTerminalError) throw new UnsupportedOperationError(error.message);
  if (error instanceof InvalidPageTokenError || error instanceof PoolContextMismatchError) {
    throw new RequestMalformedError(error.message);
  }
  throw error;
}

/**
 * The A2A request handler over the task pool. SendMessage delegates work (creates
 * the pool issue); GetTask/ListTasks read the pool through `derivePoolState`;
 * CancelTask closes an unclaimed task. Streams re-read a task when the domain event
 * bus reports a change to it (and on a slow timer for changes made elsewhere).
 */
export class PoolRequestHandler implements A2ARequestHandler {
  private readonly pokes = new EventEmitter();
  private readonly streamPollMs: number;
  private readonly actionPolicy: () => ActionPolicy;
  private readonly audit: Pick<MutationAuditLog, "trackMutation">;

  constructor(
    private readonly pool: A2ATaskPool,
    private readonly card: AgentCard,
    options: PoolRequestHandlerOptions
  ) {
    this.actionPolicy = options.actionPolicy;
    this.audit = options.audit;
    this.streamPollMs = options.streamPollMs ?? DEFAULT_STREAM_POLL_MS;
    this.pokes.setMaxListeners(0);
  }

  async getAgentCard(): Promise<AgentCard> {
    return this.card;
  }

  async getAuthenticatedExtendedAgentCard(
    _params: GetExtendedAgentCardRequest,
    _context: ServerCallContext
  ): Promise<AgentCard> {
    throw new ExtendedAgentCardNotConfiguredError();
  }

  async sendMessage(params: SendMessageRequest, context: ServerCallContext): Promise<Task> {
    return toA2ATask(await this.submit(params, context));
  }

  async *sendMessageStream(
    params: SendMessageRequest,
    context: ServerCallContext
  ): AsyncGenerator<StreamResponse, void, undefined> {
    const task = await this.submit(params, context);
    const watch = this.watch(task.number);
    yield { payload: { $case: "task", value: toA2ATask(task) } };
    yield* this.follow(task, watch, abortSignalOf(context));
  }

  async getTask(params: GetTaskRequest, _context: ServerCallContext): Promise<Task> {
    const number = taskId(params.id);
    const task = await this.pool.getTask(number);
    if (!task) throw new TaskNotFoundError(`Task ${params.id} is not an item of the task pool.`);
    return toA2ATask(task);
  }

  async listTasks(
    params: ListTasksRequest,
    _context: ServerCallContext
  ): Promise<ListTasksResponse> {
    const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new RequestMalformedError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
    }
    const empty: ListTasksResponse = { tasks: [], nextPageToken: "", pageSize, totalSize: 0 };
    let state: PoolTaskState | undefined;
    if (params.status !== TaskState.TASK_STATE_UNSPECIFIED) {
      state = (Object.keys(STATE_TO_A2A) as PoolTaskState[]).find(
        (s) => STATE_TO_A2A[s] === params.status
      );
      // failed / auth-required: a pool task is never in these states.
      if (!state) return empty;
    }
    try {
      const page = await this.pool.listTasks({
        pageSize,
        pageToken: params.pageToken || undefined,
        contextId: params.contextId || undefined,
        state,
        updatedAfter: params.statusTimestampAfter || undefined,
      });
      return {
        tasks: page.tasks.map(toA2ATask),
        nextPageToken: page.nextPageToken ?? "",
        pageSize,
        totalSize: page.totalSize,
      };
    } catch (error) {
      return mapPoolError(error);
    }
  }

  async cancelTask(params: CancelTaskRequest, context: ServerCallContext): Promise<Task> {
    const number = taskId(params.id);
    return this.guardedWrite(context, "cancel_task", "destructive", `issue:${number}`, async () => {
      try {
        const task = await this.pool.cancelTask(number);
        this.pokes.emit("changed", number);
        return toA2ATask(task);
      } catch (error) {
        return mapPoolError(error);
      }
    });
  }

  /**
   * The one path an A2A pool write takes: the permission policy first (a refusal is audited
   * as an error, like a refused tool call), then the write under one audit record.
   */
  private async guardedWrite<T>(
    context: ServerCallContext,
    action: string,
    effect: ActionEffect,
    target: string,
    run: () => Promise<T>
  ): Promise<T> {
    const meta = { tool: A2A_TOOL, action, target, actor: context.user?.userName || "anonymous" };
    const denial = actionDenialReason(this.actionPolicy(), A2A_TOOL, action, effect);
    if (denial !== undefined) {
      await this.audit.trackMutation(
        meta,
        async () => undefined,
        () => `PolicyDenied: ${denial}`
      );
      throw new UnsupportedOperationError(
        `${denial}. Change MCP_READ_ONLY / MCP_DENY_ACTIONS in the server environment and restart the server.`
      );
    }
    return this.audit.trackMutation(meta, run);
  }

  async *resubscribe(
    params: SubscribeToTaskRequest,
    context: ServerCallContext
  ): AsyncGenerator<StreamResponse, void, undefined> {
    const number = taskId(params.id);
    const watch = this.watch(number);
    let task: PoolTask | undefined;
    try {
      task = await this.pool.getTask(number);
      if (!task) throw new TaskNotFoundError(`Task ${params.id} is not an item of the task pool.`);
      if (isTerminalPoolState(task.state)) {
        throw new UnsupportedOperationError(
          `Task ${params.id} is already ${task.state}; there is nothing to subscribe to.`
        );
      }
    } catch (error) {
      watch.close();
      throw error;
    }
    yield { payload: { $case: "task", value: toA2ATask(task) } };
    yield* this.follow(task, watch, abortSignalOf(context));
  }

  async createTaskPushNotificationConfig(
    _params: TaskPushNotificationConfig,
    _context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    throw new PushNotificationNotSupportedError();
  }

  async getTaskPushNotificationConfig(
    _params: GetTaskPushNotificationConfigRequest,
    _context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    throw new PushNotificationNotSupportedError();
  }

  async listTaskPushNotificationConfigs(
    _params: ListTaskPushNotificationConfigsRequest,
    _context: ServerCallContext
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    throw new PushNotificationNotSupportedError();
  }

  async deleteTaskPushNotificationConfig(
    _params: DeleteTaskPushNotificationConfigRequest,
    _context: ServerCallContext
  ): Promise<void> {
    throw new PushNotificationNotSupportedError();
  }

  /**
   * SendMessage. A message without `taskId` delegates new work. A message that names
   * a task (an answer to `input-required`) is recorded on that task's issue.
   */
  private async submit(params: SendMessageRequest, context: ServerCallContext): Promise<PoolTask> {
    const message = params.message;
    if (!message?.messageId) throw new RequestMalformedError("message.messageId is required.");
    if (message.role !== Role.ROLE_USER) {
      throw new RequestMalformedError(
        "message.role must be ROLE_USER: only clients send messages."
      );
    }
    if (message.parts.length === 0)
      throw new RequestMalformedError("message.parts must not be empty.");
    if (message.contextId && !CONTEXT_ID_PATTERN.test(message.contextId)) {
      throw new RequestMalformedError(
        "message.contextId must be 1-128 characters of letters, digits, '.', '_', ':' or '-'."
      );
    }
    const input = messageToTaskInput(message, params.metadata);
    const submitter = context.user?.isAuthenticated
      ? context.user.userName || undefined
      : undefined;
    const target = message.taskId ? `issue:${taskId(message.taskId)}` : "task-pool";
    return this.guardedWrite(context, "send_message", "write", target, async () => {
      try {
        if (message.taskId) {
          const number = taskId(message.taskId);
          const task = await this.pool.addMessage(number, input.text, {
            submitter,
            expectedContextId: message.contextId || undefined,
          });
          this.pokes.emit("changed", number);
          return task;
        }
        return await this.pool.createTask({
          title: input.title,
          body: input.body,
          contextId: message.contextId || undefined,
          submitter,
        });
      } catch (error) {
        return mapPoolError(error);
      }
    });
  }

  /** Listen for changes to one task: domain events about it, and local pokes (cancel, message). */
  private watch(number: number): TaskChangeSignal {
    let signal: TaskChangeSignal;
    const onBus = (event: DomainEvent): void => {
      const data = event.data;
      const about =
        typeof data === "object" && data !== null && "issueNumber" in data
          ? data.issueNumber
          : undefined;
      if (event.eventType.startsWith("Task") && about === number) signal.notify();
    };
    const onPoke = (changed: number): void => {
      if (changed === number) signal.notify();
    };
    const unsubscribeBus = domainEventBus.subscribeToAll(onBus, { catchErrors: true });
    this.pokes.on("changed", onPoke);
    signal = new TaskChangeSignal(() => {
      unsubscribeBus();
      this.pokes.off("changed", onPoke);
    });
    return signal;
  }

  /**
   * Status updates after `last` was sent. Ends at a terminal state (artifacts first),
   * when a task newly needs input, or when `abort` fires; always releases `watch`.
   */
  private async *follow(
    first: PoolTask,
    watch: TaskChangeSignal,
    abort: AbortSignal | undefined
  ): AsyncGenerator<StreamResponse, void, undefined> {
    let last = first;
    try {
      if (isTerminalPoolState(last.state)) return;
      while (!abort?.aborted) {
        await watch.wait(this.streamPollMs, abort);
        if (abort?.aborted) return;
        const next = await this.pool.getTask(last.number);
        if (!next) return;
        if (next.state === last.state && next.statusMessage === last.statusMessage) continue;
        last = next;
        const terminal = isTerminalPoolState(next.state);
        if (terminal) {
          for (const artifact of next.artifacts) {
            yield {
              payload: {
                $case: "artifactUpdate",
                value: {
                  taskId: String(next.number),
                  contextId: next.contextId,
                  artifact: toArtifact(artifact),
                  append: false,
                  lastChunk: true,
                  metadata: undefined,
                },
              },
            };
          }
        }
        yield {
          payload: {
            $case: "statusUpdate",
            value: {
              taskId: String(next.number),
              contextId: next.contextId,
              status: toStatus(next),
              metadata: undefined,
            },
          },
        };
        if (terminal || next.state === "input_required") return;
      }
    } finally {
      watch.close();
    }
  }
}

function abortSignalOf(context: ServerCallContext): AbortSignal | undefined {
  const signal = context.state.get(A2A_ABORT_SIGNAL_KEY);
  return signal instanceof AbortSignal ? signal : undefined;
}
