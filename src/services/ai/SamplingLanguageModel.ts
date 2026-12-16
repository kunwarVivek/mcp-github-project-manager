/**
 * MCP Sampling Language Model Adapter
 *
 * Wraps MCP's `sampling/createMessage` as a Vercel AI SDK LanguageModelV4 so
 * the calling agent (Claude, Codex, Pi, etc.) does the actual LLM work.
 * Zero API keys needed — the MCP client IS the model.
 *
 * This is the zero-config default: when no explicit AI provider is configured
 * and the client supports sampling, the server routes AI requests back to it.
 */

import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from "@ai-sdk/provider";
import type { Server } from "@modelcontextprotocol/server";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/server";

/**
 * Function that sends a sampling request to the MCP client.
 * Matches the shape of `server.createMessage()`.
 */
export type SamplingRequestFn = (params: {
  messages: Array<{
    role: "user" | "assistant";
    content: { type: "text"; text: string };
  }>;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  modelPreferences?: {
    hints?: Array<{ name?: string }>;
    costPriority?: number;
    speedPriority?: number;
    intelligencePriority?: number;
  };
}) => Promise<{
  role: string;
  content: { type: string; text?: string } | string;
  model?: string;
}>;

/** Why MCP sampling cannot serve a request. */
export type SamplingUnavailableReason =
  /** The connected client did not declare the `sampling` capability. */
  | "client-unsupported"
  /**
   * The connection is on MCP 2026-07-28 or later, which has no server-to-client
   * requests: sampling is replaced by multi-round-trip `input_required` results.
   */
  | "protocol-revision";

const CONFIGURE_PROVIDER_HINT =
  "Configure an AI provider instead: set AI_MAIN_MODEL plus a provider key " +
  "(ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, ...) or " +
  "AI_MAIN_PROVIDER=openai-compatible with a base URL. See docs/CONFIGURATION.md.";

/**
 * Thrown when no AI provider is configured AND the MCP client cannot sample.
 * Raised before any wire traffic, so an AI tool fails fast with an actionable
 * message instead of waiting on a client that will never answer.
 */
export class SamplingUnavailableError extends Error {
  readonly code = "SAMPLING_UNAVAILABLE";
  /** The client cannot sample; repeating the call changes nothing. */
  readonly retryable = false;

  constructor(readonly reason: SamplingUnavailableReason) {
    super(
      reason === "client-unsupported"
        ? `No AI provider is configured and the MCP client does not support sampling. ${CONFIGURE_PROVIDER_HINT}`
        : `No AI provider is configured and this MCP connection (protocol revision 2026-07-28+) ` +
            `cannot use sampling. ${CONFIGURE_PROVIDER_HINT}`
    );
    this.name = "SamplingUnavailableError";
  }
}

/**
 * The part of the MCP `Server` sampling needs.
 */
export type SamplingServer = Pick<Server, "getClientCapabilities" | "createMessage">;

/**
 * True when the connection behind `currentServer` has finished `initialize`
 * and the client declared the `sampling` capability. Before the handshake, or
 * for a client without the capability, sampling can never answer.
 */
export function clientSupportsSampling(currentServer: () => SamplingServer | undefined): boolean {
  return currentServer()?.getClientCapabilities()?.sampling !== undefined;
}

/**
 * A `SamplingRequestFn` that asks the connected MCP client's own LLM.
 *
 * Degrades in order: the client offers sampling and the connection can carry a
 * server-to-client request → sample; otherwise throw `SamplingUnavailableError`
 * naming the cause. (A configured provider never reaches this function: the
 * factory only falls back to sampling when no provider is available.)
 */
export function createClientSamplingFn(
  currentServer: () => SamplingServer | undefined
): SamplingRequestFn {
  return async (params) => {
    // Resolved per call: the connected server instance only exists after the
    // client connects, and a 2026-07-28 probe instance is discarded.
    const server = currentServer();
    if (!server || !clientSupportsSampling(() => server)) {
      throw new SamplingUnavailableError("client-unsupported");
    }

    let result: Awaited<ReturnType<SamplingServer["createMessage"]>>;
    try {
      result = await server.createMessage({
        messages: params.messages.map((m) => ({
          role: m.role as "user" | "assistant",
          content: m.content,
        })),
        systemPrompt: params.systemPrompt,
        maxTokens: params.maxTokens ?? 4096,
        temperature: params.temperature,
        modelPreferences: params.modelPreferences,
      });
    } catch (error) {
      if (
        error instanceof SdkError &&
        error.code === SdkErrorCode.MethodNotSupportedByProtocolVersion
      ) {
        throw new SamplingUnavailableError("protocol-revision");
      }
      throw error;
    }

    const content = result.content;
    return {
      role: result.role,
      content:
        typeof content === "string"
          ? content
          : { type: "text", text: "text" in content ? String(content.text) : String(content) },
      model: result.model,
    };
  };
}

/**
 * Adapts MCP sampling/createMessage into a Vercel AI SDK LanguageModelV4.
 * The calling MCP client handles the actual LLM call.
 */
export class SamplingLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = "v4" as const;
  readonly provider = "mcp-sampling";
  readonly modelId: string;
  readonly defaultObjectGenerationMode = "json" as const;
  readonly supportedUrls: Record<string, RegExp[]> = {};

  constructor(
    private readonly samplingFn: SamplingRequestFn,
    modelId = "client-model"
  ) {
    this.modelId = modelId;
  }

  async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
    const messages: Array<{
      role: "user" | "assistant";
      content: { type: "text"; text: string };
    }> = [];
    let systemPrompt: string | undefined;

    if (options.prompt) {
      for (const msg of options.prompt) {
        if (msg.role === "system") {
          systemPrompt = msg.content;
        } else if (msg.role === "user") {
          const text = msg.content
            .map((p) => (p.type === "text" ? (p as { text: string }).text : "[non-text]"))
            .join("\n");
          messages.push({ role: "user", content: { type: "text", text } });
        } else if (msg.role === "assistant") {
          const text = msg.content
            .map((p) => (p.type === "text" ? (p as { text: string }).text : ""))
            .join("");
          if (text) {
            messages.push({ role: "assistant", content: { type: "text", text } });
          }
        }
      }
    }

    if (messages.length === 0) {
      messages.push({ role: "user", content: { type: "text", text: "Hello" } });
    }
    // When responseFormat requests JSON, reinforce in the system prompt.
    // The AI SDK injects the schema into the user prompt; we add a system-level
    // instruction to return raw JSON without markdown fences.
    if (options.responseFormat?.type === "json") {
      const jsonInstruction =
        "IMPORTANT: Respond with valid JSON only. No markdown fences, no explanation, no text before or after the JSON object.";
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${jsonInstruction}` : jsonInstruction;
    }

    const result = await this.samplingFn({
      messages,
      systemPrompt,
      maxTokens: options.maxOutputTokens ?? 4096,
      temperature: options.temperature ?? undefined,
      modelPreferences: {
        intelligencePriority: 0.7,
        speedPriority: 0.5,
        costPriority: 0.3,
      },
    });

    let text = typeof result.content === "string" ? result.content : (result.content?.text ?? "");

    // Strip markdown JSON fences that clients commonly wrap around JSON responses
    if (options.responseFormat?.type === "json") {
      text = text.trim();
      // Strip ```json ... ``` or ``` ... ```
      const fenceMatch = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/);
      if (fenceMatch) {
        text = fenceMatch[1].trim();
      }
    }

    // MCP sampling reports no token usage, so meter an estimate (~4 chars per
    // token) — otherwise sampling spend would never reach the agent budget.
    const inputChars =
      (systemPrompt?.length ?? 0) + messages.reduce((n, m) => n + m.content.text.length, 0);

    return {
      content: [{ type: "text" as const, text }],
      finishReason: { unified: "stop" as const, raw: undefined },
      usage: {
        inputTokens: {
          total: Math.ceil(inputChars / 4),
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: Math.ceil(text.length / 4), text: undefined, reasoning: undefined },
      },
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    // MCP sampling doesn't support streaming — emit full result as one chunk
    const result = await this.doGenerate(options);
    const textContent = result.content.find((c) => c.type === "text");
    const text = textContent && "text" in textContent ? textContent.text : "";

    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        const id = `sampling-${Date.now()}`;
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id });
        controller.enqueue({ type: "text-delta", id, delta: text });
        controller.enqueue({ type: "text-end", id });
        controller.enqueue({
          type: "finish",
          usage: result.usage,
          finishReason: result.finishReason,
        });
        controller.close();
      },
    });

    return { stream };
  }
}
