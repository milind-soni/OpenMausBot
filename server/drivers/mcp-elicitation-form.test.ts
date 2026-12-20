import { describe, expect, it } from "vitest";
import { formatQuestionAnswers, QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question.ts";
import { elicitationContent, elicitationForm } from "./mcp-elicitation-form.ts";

describe("mcp-elicitation-form", () => {
  it("parses titled oneOf and anyOf single-select string fields and round-trips const values", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        env: {
          type: "string",
          title: "Environment",
          description: "Target cluster",
          oneOf: [
            { const: "1", title: "Staging", description: "Pre-prod" },
            { const: "2", title: "Production", description: "Live users" },
          ],
        },
        region: {
          type: "string",
          description: "Deployment region",
          anyOf: [
            { const: "us-east", title: "US East" },
            { const: "eu-west", title: "EU West" },
          ],
        },
      },
      required: ["env"],
    });

    expect(fields).not.toBeNull();
    expect(fields!.map((field) => field.ask)).toEqual([
      {
        question: "env: Target cluster",
        header: "Environment",
        options: [
          { label: "Staging", description: "Pre-prod" },
          { label: "Production", description: "Live users" },
        ],
        custom: false,
      },
      {
        question: "region: Deployment region",
        optional: true,
        options: [
          { label: "US East" },
          { label: "EU West" },
        ],
        custom: false,
      },
    ]);

    const reply = formatQuestionAnswers(fields!.map((f) => f.ask), [["Production"], ["EU West"]]);
    expect(elicitationContent(fields!, reply)).toEqual({ env: "2", region: "eu-west" });

    // Optional field omitted still succeeds; unknown free text is declined.
    const onlyRequired = formatQuestionAnswers(fields!.map((f) => f.ask), [["Staging"], []]);
    expect(elicitationContent(fields!, onlyRequired)).toEqual({ env: "1" });
    const freeText = formatQuestionAnswers(fields!.map((f) => f.ask), [["Canary"], []]);
    expect(elicitationContent(fields!, freeText)).toBeNull();
  });

  it("disambiguates colliding or blank titles in titled oneOf options and declines duplicate const values", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [
            { const: "a", title: "Same" },
            { const: "b", title: "Same" },
            { const: "c", title: "  " },
          ],
        },
      },
      required: ["choice"],
    });
    expect(fields).not.toBeNull();
    expect(fields![0]!.ask.options.map((option) => option.label)).toEqual(['"a"', '"b"', "c"]);
    expect(elicitationContent(fields!, '"b"')).toEqual({ choice: "b" });
    expect(elicitationContent(fields!, "c")).toEqual({ choice: "c" });

    // Duplicate const values cannot be disambiguated.
    expect(elicitationForm({
      type: "object",
      properties: {
        dup: {
          type: "string",
          oneOf: [
            { const: "1", title: "First" },
            { const: "1", title: "Second" },
          ],
        },
      },
    })).toBeNull();
  });

  it("parses array multi-select with items.anyOf (omitted items.type) and generic items.enum", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        checks: {
          type: "array",
          title: "Checks",
          description: "Which checks to run?",
          minItems: 1,
          maxItems: 2,
          items: {
            anyOf: [
              { const: "1", title: "Type checking", description: "tsc" },
              { const: "2", title: "Linting" },
              { const: "3", title: "Tests, unit" },
            ],
          },
        },
        tags: {
          type: "array",
          description: "Release tags",
          items: {
            type: "string",
            enum: ["alpha", "beta", "rc"],
          },
        },
      },
      required: ["checks"],
    });

    expect(fields).not.toBeNull();
    expect(fields![0]!.ask).toEqual({
      question: "checks: Which checks to run?",
      header: "Checks",
      multiSelect: true,
      options: [
        { label: "Type checking", description: "tsc" },
        { label: "Linting" },
        { label: "Tests, unit" },
      ],
      custom: false,
    });
    expect(fields![1]!.ask).toEqual({
      question: "tags: Release tags",
      optional: true,
      multiSelect: true,
      options: [{ label: "alpha" }, { label: "beta" }, { label: "rc" }],
      custom: false,
    });

    const ok = formatQuestionAnswers(
      fields!.map((f) => f.ask),
      [["Type checking", "Tests, unit"], ["alpha", "rc"]],
    );
    expect(elicitationContent(fields!, ok)).toEqual({
      checks: ["1", "3"],
      tags: ["alpha", "rc"],
    });

    // Exceeding maxItems (2) is declined.
    const tooMany = formatQuestionAnswers(
      fields!.map((f) => f.ask),
      [["Type checking", "Linting", "Tests, unit"], []],
    );
    expect(elicitationContent(fields!, tooMany)).toBeNull();

    // Free text on fixed multi-select is declined.
    const freeText = formatQuestionAnswers(
      fields!.map((f) => f.ask),
      [["Type checking", "custom check"], []],
    );
    expect(elicitationContent(fields!, freeText)).toBeNull();

    // Dismissing declines.
    expect(elicitationContent(fields!, QUESTION_DISMISS_MESSAGE)).toBeNull();
  });

  it("declines invalid minItems and maxItems bounds", () => {
    const baseItems = { anyOf: [{ const: "1", title: "One" }, { const: "2", title: "Two" }] };
    for (const bounds of [
      { maxItems: 0 },
      { minItems: 3, maxItems: 3 },
      { minItems: 2, maxItems: 1 },
      { minItems: -1 },
      { maxItems: 1.5 },
    ]) {
      expect(elicitationForm({
        type: "object",
        properties: { pick: { type: "array", ...bounds, items: baseItems } },
      })).toBeNull();
    }
  });

  it("preserves secret-field, unsafe-key, and nested-schema protections", () => {
    expect(elicitationForm({
      type: "object",
      properties: { api_key: { type: "string", oneOf: [{ const: "a", title: "A" }] } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { safe: { type: "string", writeOnly: true, oneOf: [{ const: "a", title: "A" }] } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: Object.fromEntries([["__proto__", { type: "string" }]]),
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { arr: { type: "array", items: { type: "object", properties: { a: { type: "string" } } } } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { both: { type: "string", enum: ["a"], oneOf: [{ const: "a", title: "A" }] } },
    })).toBeNull();
  });
});
