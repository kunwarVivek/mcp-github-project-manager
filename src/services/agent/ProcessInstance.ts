import { randomUUID } from "node:crypto";

/**
 * Identifies this server process. Stored on an agent record at registration so a
 * second live process claiming the same agent identity can be told apart from the
 * owner resuming after a restart (a restart is a new process, but the old one is
 * stale by then).
 */
export const PROCESS_INSTANCE_ID = randomUUID();
