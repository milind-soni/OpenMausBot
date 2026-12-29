import { describe, expect, it } from "vitest";
import { formatQuestionAnswers, QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question.ts";
import { parseAntigravityElicitationForm } from "./antigravity-elicitation.ts";
import {
  MAX_ELICITATION_OPTION_LENGTH,
  MAX_ELICITATION_OPTIONS,
  MAX_ELICITATION_TOTAL_OPTION_CHARS,
} from "./mcp-elicitation-form.ts";

const otherField = { type: "string", title: "Other", description: "Optional free-form answer" };

const singleChoiceField = {
  type: "string",
  title: "Which environment?",
  oneOf: [
    { const: "1", title: "staging", description: "Staging cluster" },
    { const: "2", title: "production", description: "Production cluster" },
  ],
};

const multiChoiceField = {
  type: "array",
  title: "Which checks should run?",
  items: {
    anyOf: [
      { const: "1", title: "Type checking" },
      { const: "2", title: "Linting" },
      { const: "3", title: "Fuzzing" },
    ],
  },
};

describe("parseAntigravityElicitationForm", () => {
  it("sorts qN numerically, folds qN_other for single and multi-select, promotes title, and round-trips const values", () => {
    const form = parseAntigravityElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 3 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: singleChoiceField,
          q1_other: otherField,
          q10: { type: "string", title: "Ship it?", oneOf: [{ const: "1", title: "Yes" }] },
          q10_other: otherField,
          q2: multiChoiceField,
          q2_other: otherField,
        },
      },
    });

    expect(form).not.toBeNull();
    expect(form!.tool).toBe("ask_user");
    expect(form!.questions).toEqual([
      {
        header: "Question 1",
        question: "Which environment?",
        optional: true,
        options: [
          { label: "staging", description: "Staging cluster" },
          { label: "production", description: "Production cluster" },
        ],
      },
      {
        header: "Question 2",
        question: "Which checks should run?",
        multiSelect: true,
        optional: true,
        options: [
          { label: "Type checking" },
          { label: "Linting" },
          { label: "Fuzzing" },
        ],
      },
      {
        header: "Question 3",
        question: "Ship it?",
        optional: true,
        options: [{ label: "Yes" }],
      },
    ]);

    // Standard selections round-trip to 1-based const values.
    const matched = formatQuestionAnswers(form!.questions, [
      ["production"],
      ["Type checking", "Fuzzing"],
      ["Yes"],
    ]);
    expect(form!.answered(matched)).toEqual({
      q1: "2",
      q2: ["1", "3"],
      q10: "1",
    });

    // Unmatched custom text goes to qN_other, omitting qN; optional q10 can be skipped.
    const custom = formatQuestionAnswers(form!.questions, [
      ["Use canary"],
      ["Only integration checks"],
      [],
    ]);
    expect(form!.answered(custom)).toEqual({
      q1_other: "Use canary",
      q2_other: "Only integration checks",
    });

    // Multi-select with both picked options and custom text sends both q2 and q2_other.
    const mixed = formatQuestionAnswers(form!.questions, [
      [],
      ["Type checking", "Fuzzing", "Also run smoke tests"],
      [],
    ]);
    expect(form!.answered(mixed)).toEqual({
      q2: ["1", "3"],
      q2_other: "Also run smoke tests",
    });

    expect(form!.answered(QUESTION_DISMISS_MESSAGE)).toBeNull();
  });

  it("supports up to 6 visible qN questions when companion qN_other doubles the property count", () => {
    const properties: Record<string, unknown> = {};
    for (let i = 1; i <= 6; i += 1) {
      properties[`q${i}`] = {
        type: "string",
        title: `Prompt ${i}?`,
        oneOf: [{ const: "1", title: "Yes" }, { const: "2", title: "No" }],
      };
      properties[`q${i}_other`] = otherField;
    }
    const form = parseAntigravityElicitationForm({
      mode: "form",
      message: "The agent has 6 questions.",
      requestedSchema: { type: "object", properties },
    });
    expect(form).not.toBeNull();
    expect(form!.questions).toHaveLength(6);

    // 7 visible questions exceed MAX_QUESTIONS and are declined.
    properties.q7 = { type: "string", title: "Prompt 7?", oneOf: [{ const: "1", title: "Yes" }] };
    properties.q7_other = otherField;
    expect(parseAntigravityElicitationForm({
      mode: "form",
      message: "The agent has 7 questions.",
      requestedSchema: { type: "object", properties },
    })).toBeNull();
  });

  it("disambiguates blank and colliding option titles while preserving const round-trip", () => {
    const form = parseAntigravityElicitationForm({
      mode: "form",
      message: "The agent has 1 question.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Pick an option",
            oneOf: [
              { const: "1", title: "Default" },
              { const: "2", title: "Default" },
              { const: "3", title: "   " },
              { const: "4", title: "Default (2)" },
            ],
          },
          q1_other: otherField,
        },
      },
    });
    expect(form).not.toBeNull();
    const labels = form!.questions[0]!.options.map((option) => option.label);
    expect(labels).toEqual(["Default (1)", "Default (3)", "3", "Default (2)"]);
    expect(form!.answered("Default (3)")).toEqual({ q1: "2" });
    expect(form!.answered("3")).toEqual({ q1: "3" });
    expect(form!.answered("Default (2)")).toEqual({ q1: "4" });
  });

  it("enforces required fields and multi-select item bounds", () => {
    const form = parseAntigravityElicitationForm({
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: singleChoiceField,
          q1_other: otherField,
          q2: { ...multiChoiceField, minItems: 1, maxItems: 2 },
          q2_other: otherField,
        },
        required: ["q1", "q2"],
      },
    });
    expect(form).not.toBeNull();
    expect(form!.questions[0]!.optional).toBeUndefined();
    expect(form!.questions[1]!.optional).toBeUndefined();

    // Missing required q2 is rejected.
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["staging"], []]))).toBeNull();
    // Single-select custom text satisfies required q1 via q1_other; q2 needs 1..2 items.
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["custom env"], ["Type checking"]]))).toEqual({
      q1_other: "custom env",
      q2: ["1"],
    });
    // 3 selections violate maxItems: 2.
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["staging"], ["Type checking", "Linting", "Fuzzing"]]))).toBeNull();
  });

  it("enforces string limits declared on qN_other companion fields", () => {
    const form = parseAntigravityElicitationForm({
      mode: "form",
      message: "The agent has 1 question.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: singleChoiceField,
          q1_other: { ...otherField, maxLength: 5 },
        },
      },
    });
    expect(form).not.toBeNull();
    expect(form!.answered("short")).toEqual({ q1_other: "short" });
    expect(form!.answered("too long answer")).toBeNull();
  });

  it("returns null for non-ask_question schemas, URL mode, invalid bounds, and secret fields", () => {
    // Generic MCP form should fall through to elicitationForm.
    expect(parseAntigravityElicitationForm({
      mode: "form",
      message: "Enter repo",
      requestedSchema: { type: "object", properties: { repo: { type: "string" } } },
    })).toBeNull();

    expect(parseAntigravityElicitationForm({
      mode: "url",
      url: "https://example.com",
      message: "Open link",
    })).toBeNull();

    expect(parseAntigravityElicitationForm({
      mode: "form",
      message: "Bad bounds",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { ...multiChoiceField, minItems: 4 },
          q1_other: otherField,
        },
      },
    })).toBeNull();

    expect(parseAntigravityElicitationForm({
      mode: "form",
      message: "Secret",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { ...singleChoiceField, writeOnly: true },
          q1_other: otherField,
        },
      },
    })).toBeNull();
  });

  it("rejects enum alongside oneOf/anyOf and unsupported branch or items constraints", () => {
    // String field with enum alongside oneOf.
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { ...singleChoiceField, enum: ["1"] },
        },
      },
    })).toBeNull();

    // Array field with items.enum alongside items.anyOf.
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "array",
            title: "Checks",
            items: { ...multiChoiceField.items, enum: ["1"] },
          },
        },
      },
    })).toBeNull();

    // Titled choice branch violating maxLength or carrying unsupported keyword.
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Pick",
            oneOf: [{ const: "abcd", title: "Long", maxLength: 1 }],
          },
        },
      },
    })).toBeNull();

    // Array items constraint violated by a choice or unsupported keyword.
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "array",
            title: "Pick",
            items: {
              maxLength: 1,
              anyOf: [{ const: "1", title: "One" }, { const: "1234", title: "Long" }],
            },
          },
        },
      },
    })).toBeNull();
    // Array field carrying unsupported array-level constraints such as `contains` or `prefixItems`.
    for (const extra of [{ contains: { const: "1" } }, { prefixItems: [{ const: "1" }] }, { uniqueItems: "yes" }, { writeOnly: true }]) {
      expect(parseAntigravityElicitationForm({
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              ...multiChoiceField,
              ...extra,
            },
          },
        },
      })).toBeNull();
    }

    // No-op `writeOnly: false` on an array field remains accepted.
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { ...multiChoiceField, writeOnly: false },
        },
      },
    })).not.toBeNull();
  });

  it("disambiguates comma-colliding multi-select titles and handles 15 adversarial labels in bounded time", () => {
    const colliding = parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "array",
            title: "Pick",
            items: {
              anyOf: [
                { const: "1", title: "a" },
                { const: "2", title: "b" },
                { const: "3", title: "a, b" },
              ],
            },
          },
        },
      },
    });
    expect(colliding).not.toBeNull();
    expect(colliding!.questions[0]!.options.map((o) => o.label)).toEqual(["a", "b", '"a, b"']);
    expect(colliding!.answered(formatQuestionAnswers(colliding!.questions, [["a", "b"]]))).toEqual({ q1: ["1", "2"] });
    expect(colliding!.answered(formatQuestionAnswers(colliding!.questions, [['"a, b"']]))).toEqual({ q1: ["3"] });

    const advEntries = Array.from({ length: 15 }, (_, index) => ({
      const: String(index + 1),
      title: Array(index + 1).fill("a").join(", "),
    }));
    const adv = parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "array", title: "Many", items: { anyOf: advEntries } },
        },
      },
    });
    expect(adv).not.toBeNull();
    const advLabels = adv!.questions[0]!.options.map((o) => o.label);
    const t0 = performance.now();
    expect(adv!.answered(formatQuestionAnswers(adv!.questions, [advLabels]))).toEqual({
      q1: advEntries.map((entry) => entry.const),
    });
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("emits [] for a required minItems: 0 multi-select when omitted alongside another answer or answered via qN_other", () => {
    const form = parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: singleChoiceField,
          q2: multiChoiceField,
          q2_other: otherField,
        },
        required: ["q1", "q2"],
      },
    });
    expect(form).not.toBeNull();
    expect(form!.questions[1]!.optional).toBe(true);

    expect(form!.answered(formatQuestionAnswers(form!.questions, [["staging"], []]))).toEqual({
      q1: "1",
      q2: [],
    });
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["staging"], ["Only custom"]]))).toEqual({
      q1: "1",
      q2: [],
      q2_other: "Only custom",
    });
  });

  it("declines ask_question choices exceeding the option cap", () => {
    const oversized = Array.from({ length: MAX_ELICITATION_OPTIONS + 1 }, (_, index) => ({
      const: String(index + 1),
      title: `Option ${index + 1}`,
    }));
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { q1: { type: "string", title: "Too many", oneOf: oversized } },
      },
    })).toBeNull();

    const commaHeavy = Array.from({ length: 32 }, (_, index) => ({
      const: String(index + 1),
      title: `${"a, ".repeat(4_000)}${index}`,
    }));
    const t0 = performance.now();
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "array", title: "Heavy", items: { anyOf: commaHeavy } },
        },
      },
    })).toBeNull();
    expect(performance.now() - t0).toBeLessThan(100);

    const perOption = Math.min(3_000, MAX_ELICITATION_OPTION_LENGTH);
    const totalOverCap = Math.floor(MAX_ELICITATION_TOTAL_OPTION_CHARS / perOption) + 1;
    expect(parseAntigravityElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "array",
            title: "Too large total",
            items: {
              anyOf: Array.from({ length: totalOverCap }, (_, index) => ({
                const: String(index + 1),
                title: `${String(index).padStart(4, "0")}${"x".repeat(perOption - 4)}`,
              })),
            },
          },
        },
      },
    })).toBeNull();
  });
});
