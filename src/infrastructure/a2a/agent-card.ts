import type { AgentCard } from "@a2a-js/sdk";

/** The A2A protocol version this adapter speaks (ADR "A2A adapter"). */
export const A2A_PROTOCOL_VERSION = "1.0";
export const A2A_RPC_PATH = "/a2a";
export const A2A_CARD_PATH = "/.well-known/agent-card.json";

export interface AgentCardInput {
  /** Public origin of this server, without a trailing slash (`https://pm.example.com`). */
  baseUrl: string;
  version: string;
}

/**
 * The card agents discover this server by. The security scheme is the one inbound
 * auth the server already enforces: a bearer credential (shared token or OAuth 2.1
 * access token). Streaming is on (SSE over the domain event bus); push
 * notifications are not offered.
 */
export function buildAgentCard(input: AgentCardInput): AgentCard {
  const textAndJson = ["text/plain", "application/json"];
  const skill = (
    id: string,
    name: string,
    description: string,
    tags: string[],
    examples: string[]
  ) => ({
    id,
    name,
    description,
    tags,
    examples,
    inputModes: textAndJson,
    outputModes: textAndJson,
    securityRequirements: [],
  });
  return {
    name: "GitHub Project Manager",
    description:
      "Delegates work into a GitHub-backed task pool and tracks it to completion. " +
      "A task is a GitHub issue on the pool project: worker agents claim it, a reviewer approves it, " +
      "and the resulting pull requests are returned as artifacts.",
    supportedInterfaces: [
      {
        url: `${input.baseUrl}${A2A_RPC_PATH}`,
        protocolBinding: "JSONRPC",
        tenant: "",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    provider: undefined,
    version: input.version,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [],
      extendedAgentCard: false,
    },
    securitySchemes: {
      bearer: {
        scheme: {
          $case: "httpAuthSecurityScheme",
          value: {
            description:
              "Bearer credential: the server's shared token (EVENTS_AUTH_TOKEN) or an OAuth 2.1 access token.",
            scheme: "Bearer",
            bearerFormat: "",
          },
        },
      },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: textAndJson,
    defaultOutputModes: textAndJson,
    skills: [
      skill(
        "create_task",
        "Create a task",
        "Delegate work into the pool. The first line of the message text becomes the task title, the whole text its description. Returns the task; its id is the GitHub issue number.",
        ["tasks", "delegation", "github"],
        ["Add rate limiting to the /export endpoint", "Fix the flaky checkout test"]
      ),
      skill(
        "track_task",
        "Track a task",
        "Read a task's state (submitted, working, input-required, completed, canceled, rejected), list pool tasks, subscribe to status updates, or cancel a task no agent has claimed yet.",
        ["tasks", "status", "github"],
        ["What is the status of task 42?", "Cancel task 42"]
      ),
    ],
    signatures: [],
  };
}
