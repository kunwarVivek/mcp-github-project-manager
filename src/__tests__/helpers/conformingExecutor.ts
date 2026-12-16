import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { toOutputJsonSchema } from "../../infrastructure/tools/compound/shared/output-schema";
import { outputSchemaOf, type SpecTool } from "../../infrastructure/tools/compound/shared/spec";

/**
 * An executor that checks every result it returns against its tool's full output contract (the
 * schema the server enforces), so a suite that exercises the executor with real fixtures also
 * proves the published schema. A result that violates it fails the calling test, naming the
 * action. Kept apart from `outputContract.ts`, which loads the whole tool registry.
 */
export function conforming<A extends unknown[], R>(
  tool: SpecTool,
  execute: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  const schema = fromJsonSchema(toOutputJsonSchema(outputSchemaOf(tool)) as JsonSchemaType);
  return async (...args) => {
    const result = await execute(...args);
    const checked = await schema["~standard"].validate(JSON.parse(JSON.stringify(result)));
    if (checked.issues) {
      const action = (args[0] as { action?: string } | undefined)?.action;
      throw new Error(
        `${tool.name}.${action} violates its output schema: ${checked.issues
          .slice(0, 5)
          .map((i) => i.message)
          .join("; ")}\n${JSON.stringify(result).slice(0, 600)}`
      );
    }
    return result;
  };
}
