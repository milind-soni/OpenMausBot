import { describe, expect, it } from "vitest";
import { formatQuestionAnswers, QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question.ts";
import { parseDroidElicitationForm } from "./droid-elicitation.ts";

const otherField = (title: string) => ({
  type: "string",
  title: `${title}: Other answer`,
  description: "Enter your answer here if you select Other answer.",
});

const singleChoice = {
  type: "string",
  title: "Toolbar-color",
  description: "How should the toolbar blend with the web content?",
  oneOf: [
    { const: "option_0", title: "Match the page" },
    { const: "option_1", title: "Keep the current colour" },
    { const: "other", title: "Other answer" },
  ],
};

const multiChoice = {
  type: "array",
  title: "Checks",
  description: "Which checks should run?",
  items: {
    anyOf: [
      { const: "option_0", title: "Type checking" },
      { const: "option_1", title: "Linting" },
      { const: "other", title: "Other answer" },
    ],
  },
};

describe("parseDroidElicitationForm", () => {
  it("folds question_N_other into one card, keeps option_N ids, and sends custom text as other", () => {
    const form = parseDroidElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        required: ["question_1", "question_2"],
        properties: {
          question_2: multiChoice,
          question_2_other: otherField("Checks"),
          question_1: singleChoice,
          question_1_other: otherField("Toolbar-color"),
        },
      },
    });

    expect(form).not.toBeNull();
    expect(form!.tool).toBe("ask_user");
    expect(form!.questions).toEqual([
      {
        header: "Toolbar-color",
        question: "How should the toolbar blend with the web content?",
        options: [{ label: "Match the page" }, { label: "Keep the current colour" }],
      },
      {
        header: "Checks",
        question: "Which checks should run?",
        multiSelect: true,
        options: [{ label: "Type checking" }, { label: "Linting" }],
      },
    ]);

    expect(form!.answered(formatQuestionAnswers(form!.questions, [
      ["Keep the current colour"],
      ["Type checking", "Linting"],
    ]))).toEqual({
      question_1: "option_1",
      question_2: ["option_0", "option_1"],
    });

    expect(form!.answered(formatQuestionAnswers(form!.questions, [
      ["Use the accent colour"],
      ["Type checking", "Also run smoke tests"],
    ]))).toEqual({
      question_1: "other",
      question_1_other: "Use the accent colour",
      question_2: ["option_0", "other"],
      question_2_other: "Also run smoke tests",
    });

    expect(form!.answered(QUESTION_DISMISS_MESSAGE)).toBeNull();
  });

  it("keeps colliding multi-select labels distinct and custom text apart from option titles", () => {
    const colliding = parseDroidElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        required: ["question_1"],
        properties: {
          question_1: {
            type: "array",
            title: "Letters",
            description: "Pick letters",
            items: {
              anyOf: [
                { const: "option_0", title: "A" },
                { const: "option_1", title: "B" },
                { const: "option_2", title: "A, B" },
                { const: "other", title: "Other answer" },
              ],
            },
          },
          question_1_other: otherField("Letters"),
        },
      },
    });
    expect(colliding).not.toBeNull();
    const labels = colliding!.questions[0]!.options.map((option) => option.label);
    expect(new Set(labels).size).toBe(3);
    expect(colliding!.answered(formatQuestionAnswers(colliding!.questions, [{ picked: [labels[0]!, labels[1]!] }]))).toEqual({
      question_1: ["option_0", "option_1"],
    });

    const checks = parseDroidElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        required: ["question_1"],
        properties: {
          question_1: multiChoice,
          question_1_other: otherField("Checks"),
        },
      },
    });
    expect(checks!.answered(formatQuestionAnswers(checks!.questions, [{
      picked: ["Type checking"],
      custom: "Linting, then smoke tests",
    }]))).toEqual({
      question_1: ["option_0", "other"],
      question_1_other: "Linting, then smoke tests",
    });
  });

  it("declines answers that break the schema's item and length limits", () => {
    const form = parseDroidElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        required: ["question_1"],
        properties: {
          question_1: { ...multiChoice, maxItems: 1 },
          question_1_other: { ...otherField("Checks"), maxLength: 2 },
        },
      },
    });
    expect(form).not.toBeNull();
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["Type checking", "Linting"]]))).toBeNull();
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["long"]]))).toBeNull();
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["Type checking"]]))).toEqual({
      question_1: ["option_0"],
    });
    expect(form!.answered(formatQuestionAnswers(form!.questions, [["ok"]]))).toEqual({
      question_1: ["other"],
      question_1_other: "ok",
    });
  });

  it("returns null for a schema that is not Droid AskUser so the generic form can run", () => {
    expect(parseDroidElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { env: { type: "string", enum: ["staging", "production"] } },
      },
    })).toBeNull();
  });
});
