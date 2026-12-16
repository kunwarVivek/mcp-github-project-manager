# MCP Resource System

This document describes how the server models GitHub resources: their types and
schemas, how the MCP `github://` resources read state, and how change events
are produced and stored.

> The earlier design of this document described a `ResourceManager` (lifecycle
> and versioning) and an `OptimisticLockManager`. Neither exists in the code:
> they were removed. Concurrency control is GitHub's own — the agent registry
> uses sha compare-and-swap on the Contents API (see [architecture.md](../architecture.md))
> — and change events flow through `EventStore` / `EventSubscriptionManager`.

## Overview

The resource system consists of three parts:
1. **Resource types** — `ResourceType` / `ResourceStatus` and the Zod schemas that validate resources (`src/domain/resource-types.ts`, `src/domain/resource-schemas.ts`)
2. **MCP resources** — read-only `github://` snapshots that read GitHub and the agent registry through the services on every read (`src/infrastructure/mcp/resources.ts`)
3. **Events** — `GitHubWebhookHandler` → `EventStore` → `EventSubscriptionManager` (`src/infrastructure/events/`), exposed through the `manage_events` tool and the SSE endpoint

The MCP-facing resources (`github://config`, `github://projects`,
`github://sprints/current`, `github://milestones`, `github://agents`,
`github://tools`) are registered in `src/infrastructure/mcp/resources.ts`.

## Resource Types

Resources are defined using Zod schemas for runtime validation. This project
uses **zod 4** — `z.record` requires an explicit key schema:

```typescript
import { z } from "zod";

// Basic resource schema
const ResourceSchema = z.object({
  id: z.string(),
  type: z.enum(["project", "milestone", "issue", "sprint"]),
  version: z.number(),
  status: z.enum(["active", "deleted", "archived"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

// Example project schema
const ProjectSchema = ResourceSchema.merge(
  z.object({
    name: z.string(),
    description: z.string().optional(),
    // zod 4: z.record needs an explicit key schema
    settings: z.record(z.string(), z.unknown()).optional(),
  })
);
```

The canonical `ResourceType` and `ResourceStatus` enums live in
`src/domain/resource-types.ts`.

## Reading Resources

There is no resource cache: the server holds no copy of GitHub data between
reads (release 7.0.0 removed it). Each `github://` read goes through the
services to GitHub or, for `github://agents` and the attention digests, to the
agent registry on the `agent-registry` branch. The attention digests share a
short-lived (30 s) project snapshot within a request.

Access is checked per read:
- **Tool preset.** A resource is available only when the connection's tool preset (`MCP_TOOL_PRESET`, or the preset of that connection) includes the tool it mirrors; otherwise the read is refused with a `preset` policy denial.
- **Remote-principal ownership.** For a remote caller, `github://agents` lists only the agents that principal owns (every agent for a principal in `REMOTE_ORCHESTRATOR_PRINCIPALS`), and `ownerPrincipal` is shown only on the caller's own agents. `github://attention/worker/{agentId}` is limited the same way; the bare worker digest carries no insights.

## Change Events

Resource changes arrive from GitHub webhooks. `GitHubWebhookHandler` verifies the
HMAC signature (fail-closed), `EventStore` keeps recent events (persisted under
`CACHE_DIRECTORY/events`, pruned after `EVENT_RETENTION_DAYS`), and `EventSubscriptionManager` fans them out to
subscribers. Clients read them through `manage_events` (`subscribe`,
`get_recent`, `replay`) or the SSE endpoint, which requires `EVENTS_AUTH_TOKEN`.

## Best Practices

1. Reads
   - Read through the services; do not keep local copies of GitHub data
2. Concurrent writes
   - Rely on GitHub's own concurrency primitives (compare-and-swap on the
     Contents API for the agent registry; field-level writes elsewhere)
   - Never read-modify-write a shared record from a stale copy
3. Error handling
   - Resource read failures are logged and surface to the client as a clean `McpError`

## Adding New Resource Types

1. Define the resource schema:
```typescript
const NewResourceSchema = ResourceSchema.merge(
  z.object({
    // Resource-specific fields
  })
);
```

2. Add the resource type to the `ResourceType` enum:
```typescript
// src/domain/resource-types.ts
export enum ResourceType {
  NEW_RESOURCE = "new-resource",
  // ...
}
```

3. Create specific types for creation and updates:
```typescript
type CreateNewResourceData = Omit<NewResource, 'id' | 'type' | /* ... */>;
type UpdateNewResourceData = Partial<CreateNewResourceData>;
```

4. Add the schema to `src/domain/resource-schemas.ts` and the repository / service that reads and writes it.

## Monitoring

Consider monitoring:
- Event processing delays (`/health` reports event store and subscription statistics)
- Error rates by resource type
