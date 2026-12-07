import { CACHE_DIRECTORY } from "../../../../env";
import { EventStore } from "../../../events/EventStore";
import { EventSubscriptionManager } from "../../../events/EventSubscriptionManager";

let _eventSubMgr: EventSubscriptionManager | null = null;

export function getEventSubscriptionManager(): EventSubscriptionManager {
  if (!_eventSubMgr) {
    _eventSubMgr = new EventSubscriptionManager();
  }
  return _eventSubMgr;
}

let _eventStore: EventStore | null = null;

export function getEventStore(): EventStore {
  if (!_eventStore) {
    _eventStore = new EventStore({
      storageDirectory: `${CACHE_DIRECTORY}/events`,
      enableCompression: true,
    });
  }
  return _eventStore;
}
