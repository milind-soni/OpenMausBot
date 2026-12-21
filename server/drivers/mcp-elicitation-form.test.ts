import { describe, expect, it } from "vitest";

import { formatQuestionAnswers } from "../../shared/ask-question.ts";
import { elicitationContent, elicitationForm } from "./mcp-elicitation-form.ts";

describe("MCP elicitation form choices", () => {
  it("parses titled oneOf choices and round-trips their const values", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        color: {
          type: "string",
          title: "Color",
          oneOf: [
            { const: "1", title: "Red" },
            { const: "2", title: "Blue" },
          ],
        },
      },
      required: ["color"],
    });
    expect(fields).toHaveLength(1);
    expect(fields![0]).toMatchObject({
      name: "color",
      choices: ["Red", "Blue"],
      values: ["1", "2"],
      ask: { options: [{ label: "Red" }, { label: "Blue" }], custom: false },
    });
    expect(elicitationContent(fields!, formatQuestionAnswers(fields!.map((field) => field.ask), [["Blue"]]))).toEqual({ color: "2" });
  });

  it("parses titled array items as a multi-select and validates count bounds", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        colors: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: {
            anyOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
              { const: "3", title: "Green" },
            ],
          },
        },
      },
      required: ["colors"],
    });
    expect(fields![0]).toMatchObject({
      multiSelect: true,
      choices: ["Red", "Blue", "Green"],
      values: ["1", "2", "3"],
      ask: { multiSelect: true, options: [{ label: "Red" }, { label: "Blue" }, { label: "Green" }] },
    });
    expect(elicitationContent(fields!, formatQuestionAnswers(fields!.map((field) => field.ask), [["Red", "Green"]]))).toEqual({ colors: ["1", "3"] });
    expect(elicitationContent(fields!, formatQuestionAnswers(fields!.map((field) => field.ask), [["Red", "Blue", "Green"]]))).toBeNull();
  });

  it("keeps declining nested shapes, unknown option values, and credential fields", () => {
    expect(elicitationForm({ properties: { color: { type: "string", allOf: [{ const: "1" }] } } })).toBeNull();
    expect(elicitationForm({ properties: { token: { type: "string" } } })).toBeNull();
    const fields = elicitationForm({
      properties: { color: { type: "string", anyOf: [{ const: "1", title: "Red" }] } },
    })!;
    expect(elicitationContent(fields, formatQuestionAnswers(fields.map((field) => field.ask), [["Purple"]]))).toBeNull();
  });
});
