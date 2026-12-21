import { describe, expect, it } from "vitest";

import { formatQuestionAnswers, QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question.ts";
import { antigravityElicitationRequest } from "./antigravity-elicitation.ts";

function formParams() {
  return {
    sessionId: "session-1",
    mode: "form",
    message: "Please answer both questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q10: {
          type: "string",
          title: "Second question?",
          oneOf: [
            { const: "1", title: "Blue" },
            { const: "2", title: "Green" },
          ],
        },
        q10_other: { type: "string", title: "Other" },
        q2: {
          type: "array",
          title: "Pick colors",
          description: "Choose colors",
          items: {
            anyOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Yellow" },
            ],
          },
        },
        q2_other: { type: "string", title: "Other" },
      },
      required: ["q10", "q2"],
    },
  };
}

describe("Antigravity ask_question elicitation", () => {
  it("sorts qN numerically, folds qN_other, and round-trips 1-based values", () => {
    const request = antigravityElicitationRequest();
    const parsed = request.parse(formParams())!;
    expect(request.declinable).toBe(true);
    expect(request.cancelled).toEqual({ action: "cancel" });
    expect(parsed.questions.map((question) => question.question)).toEqual(["Choose colors", "Second question?"]);
    expect(parsed.questions[0]).toMatchObject({ multiSelect: true, header: "Pick colors" });
    expect(parsed.questions[1]).toMatchObject({ header: "Second question?" });
    expect(parsed.questions[1]!.custom).toBeUndefined();
    expect(parsed.questions[1]!.options).toEqual([{ label: "Blue" }, { label: "Green" }]);
    expect(parsed.answered(formatQuestionAnswers(parsed.questions, [["Red", "Purple"], ["Green"]]))).toEqual({
      action: "accept",
      content: { q2: ["1"], q2_other: "Purple", q10: "2" },
    });
  });

  it("declines missing required values, invalid forms, URL mode, and dismissal", () => {
    const request = antigravityElicitationRequest();
    const parsed = request.parse(formParams())!;
    expect(parsed.answered(formatQuestionAnswers(parsed.questions, [["Red"], []]))).toBeNull();
    expect(parsed.answered(QUESTION_DISMISS_MESSAGE)).toBeNull();
    expect(request.parse({ ...formParams(), mode: "url" })).toBeNull();
    expect(request.parse({ requestedSchema: { properties: { q1_other: { type: "string" } } } })).toBeNull();
    expect(request.parse({ requestedSchema: { properties: { q1: { type: "string", title: "Question", oneOf: [{ const: "1", title: "One" }] } } } })).not.toBeNull();
  });
});
