# A2A (Agent2Agent) server

Let other vendors' agents delegate work into the agent task pool and follow it over the open A2A v1 protocol. Design and the state table: [ADR-017](../adr/017-a2a-task-pool-adapter.md).

## Turn it on

```bash
A2A_ENABLED=true
A2A_PROJECT_ID=PVT_kwXXXX          # the pool: a GitHub Project (v2) the agents claim from
EVENTS_AUTH_TOKEN=...              # or OAUTH_ISSUER + OAUTH_AUDIENCE: inbound auth is required
A2A_PUBLIC_URL=https://pm.example.com   # behind a proxy; default http://HTTP_HOST:HTTP_PORT
```

Without `A2A_PROJECT_ID` the server refuses to start. Without inbound credentials `POST /a2a` answers 503 (fail closed). The `agent_*` project fields must exist on the project (`agent_manage` action `setup_fields`), as for any agent work.

## Endpoints

| Path | Auth | What |
|---|---|---|
| `GET /.well-known/agent-card.json` | public | the agent card (v1 proto-JSON) |
| `POST /a2a` | bearer | JSON-RPC 2.0: `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask` |

Send `A2A-Version: 1.0` (the SDK clients do). Task id = the GitHub issue number (`"42"`).

## Use it with the SDK client

```ts
import { ClientFactory } from "@a2a-js/sdk/client";

const client = await new ClientFactory().createFromUrl("https://pm.example.com");
const task = await client.sendMessage({
  tenant: "",
  message: {
    messageId: crypto.randomUUID(), contextId: "", taskId: "", role: 1, // ROLE_USER
    parts: [{ content: { $case: "text", value: "Add rate limiting\n\nLimit /export to 10 rps." },
              metadata: undefined, filename: "", mediaType: "text/plain" }],
    metadata: undefined, extensions: [], referenceTaskIds: [],
  },
  configuration: undefined,
  metadata: undefined,
});
// task.id === "42": a GitHub issue on the pool project, labeled A2A_TASK_LABEL
```

(Pass an `Authorization: Bearer ...` header through the transport's `fetchImpl`.)

## What a client sees

| Pool item | State |
|---|---|
| queued | `SUBMITTED` |
| claimed by an agent / in review | `WORKING` |
| review rejected (feedback is the status message) or blocked | `INPUT_REQUIRED` — answer with `SendMessage` carrying the `taskId` |
| done | `COMPLETED`, pull requests as artifacts |
| closed as not planned | `CANCELED` |
| closed as duplicate | `REJECTED` |

`CancelTask` works only before an agent claims the task (`-32002` otherwise). `SendMessage` returns at once; follow with `GetTask` or `SendStreamingMessage`/`SubscribeToTask` (SSE; ends at a terminal state).

## Limits

- One pool per server, shared by every authenticated caller.
- No push notifications, no extended card, no REST/gRPC binding, no `raw` file parts.
- Stream updates for changes made outside this process arrive within 30 s.
