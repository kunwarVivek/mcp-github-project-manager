import { unknownAction } from "../../shared/errors";
import { getEventStore, getEventSubscriptionManager } from "../../shared/events";
import type { ManageEventsArgs } from "./schema";

export async function executeManageEvents(args: ManageEventsArgs): Promise<unknown> {
  const { action, ...rest } = args;

  switch (action) {
    case "subscribe": {
      const mgr = getEventSubscriptionManager();
      const subscriptionId = mgr.subscribe({
        clientId: rest.clientId as string,
        filters: (rest.filters as Array<Record<string, unknown>>) || [],
        transport: (rest.transport as "sse" | "webhook" | "internal") || "internal",
        endpoint: rest.endpoint,
        expiresAt: rest.expiresAt,
      });
      return {
        success: true,
        subscriptionId,
        message: `Subscription created successfully for client ${rest.clientId}`,
      };
    }

    case "get_recent": {
      const store = getEventStore();
      const query: Record<string, unknown> = {};
      if (rest.resourceType) query.resourceType = rest.resourceType;
      if (rest.resourceId) query.resourceId = rest.resourceId;
      if (rest.eventType) query.eventType = rest.eventType;
      if (rest.limit) query.limit = rest.limit;
      const events = await store.getEvents(query as Parameters<typeof store.getEvents>[0]);
      return { success: true, events, count: events.length };
    }

    case "replay": {
      const store = getEventStore();
      const query: Record<string, unknown> = {
        fromTimestamp: rest.fromTimestamp,
        limit: rest.limit ?? 1000,
      };
      if (rest.toTimestamp) query.toTimestamp = rest.toTimestamp;
      if (rest.resourceType) query.resourceType = rest.resourceType;
      if (rest.resourceId) query.resourceId = rest.resourceId;
      const events = await store.getEvents(query as Parameters<typeof store.getEvents>[0]);
      return {
        success: true,
        events,
        count: events.length,
        fromTimestamp: rest.fromTimestamp,
        toTimestamp: rest.toTimestamp,
      };
    }

    default:
      unknownAction("manage_events", action);
  }
}
