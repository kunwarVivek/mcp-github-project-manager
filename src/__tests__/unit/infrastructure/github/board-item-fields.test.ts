import { describe, expect, it } from "vitest";
import {
  BOARD_FIELD_VALUES_PAGE_SIZE,
  boardItemFieldsSelection,
  readBoardClaimFields,
} from "../../../../infrastructure/github/board-item-fields";

describe("board claim fields are read by name (GH-10)", () => {
  it("the selection asks for the claim fields by name next to a capped page", () => {
    const selection = boardItemFieldsSelection();

    expect(selection).toContain("fieldValueByName");
    expect(selection).toContain(`fieldValues(first: ${BOARD_FIELD_VALUES_PAGE_SIZE})`);
  });

  it("an item with more set values than one page still reports its claimant", () => {
    // The page holds 100 other fields and no claim; the by-name alias carries it.
    const page = Array.from({ length: BOARD_FIELD_VALUES_PAGE_SIZE }, (_, i) => ({
      field: { name: `other_${i}` },
      text: "x",
    }));
    const selection = boardItemFieldsSelection();
    const alias = /(\w+): projectV2ItemFieldValueByName|(\w+): fieldValueByName/.exec(selection);
    expect(alias).not.toBeNull();

    const claimed = readBoardClaimFields({
      fieldValues: { pageInfo: { hasNextPage: true }, nodes: page },
      ...aliased(selection, "agent_claimed_by", { text: "agent-7" }),
    } as never);

    expect(claimed).toMatchObject({ claimedBy: "agent-7", truncated: true });
  });
});

/** The response key the selection uses for a field's by-name alias. */
function aliased(selection: string, fieldName: string, value: object): Record<string, object> {
  const match = new RegExp(`(\\w+): fieldValueByName\\(name: "${fieldName}"\\)`).exec(selection);
  if (!match?.[1]) throw new Error(`no alias for ${fieldName} in: ${selection}`);
  return { [match[1]]: value };
}
