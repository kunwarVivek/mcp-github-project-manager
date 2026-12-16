import { failedOutcome, makeListResult, okOutcome } from "../../../../../domain/contract";
import {
  type CloudEvent,
  type CloudEventData,
  toCloudEvent,
} from "../../../../events/EventEnvelope";
import type { EventPage } from "../../../../events/EventStore";
import { SubscriptionLimitError } from "../../../../events/EventSubscriptionManager";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { getEventStore, getSubscriptionManager } from "../../shared/runtime";
import { type ManageEventsArgs, manageEventsTool } from "./schema";

const toSummary = (event: CloudEvent<CloudEventData>) => ({
  id: event.id,
  type: event.type,
  time: event.time,
  subject: event.subject,
  resourceType: event.data.resourceType,
  resourceId: event.data.resourceId,
  action: event.data.action,
});

/** One page of the store as a contract-v2 list of CloudEvents. */
function listOf(page: EventPage) {
  return makeListResult(page.events.map(toCloudEvent), {
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    view: "detail",
  });
}

export async function executeManageEvents(args: ManageEventsArgs): Promise<unknown> {
  switch (args.action) {
    case "subscribe": {
      let subscriptionId: string;
      try {
        subscriptionId = getSubscriptionManager().subscribe({
          clientId: args.clientId,
          filters: args.filters,
          transport: args.transport,
          expiresAt: args.expiresAt,
        });
      } catch (error) {
        if (!(error instanceof SubscriptionLimitError)) throw error;
        return failedOutcome(error.code, {
          state: {
            message: error.message,
            hint: "Subscriptions are per clientId: reuse the clientId's existing subscription or wait for it to expire",
          },
        });
      }
      return okOutcome(
        { subscriptionId, clientId: args.clientId, transport: args.transport },
        {
          nextActions: [
            nextAction(
              manageEventsTool,
              { action: "get_recent" },
              "See the events this subscription will receive"
            ),
          ],
        }
      );
    }

    case "get_recent": {
      const page = await getEventStore().getEventsPage({
        resourceType: args.resourceType,
        resourceId: args.resourceId,
        eventType: args.eventType,
        kind: args.kind,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(listOf(page), args.view, toSummary);
    }

    case "replay": {
      const page = await getEventStore().getEventsPage({
        fromTimestamp: args.fromTimestamp,
        toTimestamp: args.toTimestamp,
        resourceType: args.resourceType,
        resourceId: args.resourceId,
        kind: args.kind,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(listOf(page), args.view, toSummary);
    }

    default:
      return unknownAction("manage_events", (args as { action: string }).action);
  }
}
