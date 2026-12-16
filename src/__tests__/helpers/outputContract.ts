import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { fullOutputSchemaOf } from "../../infrastructure/tools/compound/compound-tool-definitions";

/**
 * Validates a tool result against the tool's full output contract (the schema the server enforces;
 * `tools/list` shows only the envelope), with the SDK's own JSON Schema validator. Returns the violations
 * (empty when the value conforms), or undefined when the tool publishes no output schema.
 */
export async function outputViolations(
  tool: string,
  structuredContent: unknown
): Promise<string[] | undefined> {
  const full = fullOutputSchemaOf(tool);
  if (!full) return undefined;
  const schema = fromJsonSchema(full as JsonSchemaType);
  const result = await schema["~standard"].validate(structuredContent);
  return result.issues ? result.issues.map((i) => i.message) : [];
}
