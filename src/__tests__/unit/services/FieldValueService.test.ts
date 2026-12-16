import { beforeEach, describe, expect, it } from "vitest";
import { clearBoardFieldMaps } from "../../../infrastructure/agent/BoardGateway";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import { FieldValueService } from "../../../services/FieldValueService";

const FIELDS = {
  node: {
    fields: {
      nodes: [
        { id: "f-status", name: "agent_status", options: [{ id: "o1", name: "review" }] },
        { id: "f-entered", name: "Status Entered At", dataType: "TEXT" },
        { id: "f-prio", name: "Priority", dataType: "SINGLE_SELECT" },
      ],
    },
  },
};

function serviceWriting(fieldName: string) {
  /** The stamp writes seen: the value written to `Status Entered At`. */
  const stamped: string[] = [];
  const graphql = async (
    query: string,
    variables: Record<string, string> = {}
  ): Promise<unknown> => {
    if (!query.includes("updateProjectV2ItemFieldValue")) return FIELDS;
    if (variables.f0 === "f-entered" && variables.v0 !== undefined) stamped.push(variables.v0);
    return {};
  };
  const factory = {
    graphql,
    createFieldValueRepository: () => ({ setValue: async () => fieldName }),
  } as unknown as GitHubRepositoryFactory;
  return { service: new FieldValueService(factory), stamped };
}

describe("FieldValueService.setFieldValue", () => {
  beforeEach(() => clearBoardFieldMaps());

  it.each(["agent_status", "Status"])(
    "stamps Status Entered At when %s is set by hand",
    async (name) => {
      const before = Date.now();
      const { service, stamped } = serviceWriting(name);

      await service.setFieldValue({
        projectId: "P",
        itemId: "I",
        fieldId: "f-status",
        value: "review",
      });

      expect(stamped).toHaveLength(1);
      expect(Date.parse(stamped[0] ?? "")).toBeGreaterThanOrEqual(before);
    }
  );

  it("leaves other fields without a stamp", async () => {
    const { service, stamped } = serviceWriting("Priority");
    await service.setFieldValue({ projectId: "P", itemId: "I", fieldId: "f-prio", value: "High" });
    expect(stamped).toHaveLength(0);
  });
});
