import { describe, expect, it } from "vitest";
import { MAX_OPTIONS, MAX_QUESTIONS } from "../../../shared/ask-question.ts";
import { elicitationForm } from "./questions.ts";

const form = (properties: Record<string, unknown>, required: string[] = []) =>
  elicitationForm({ elicitationSource: "tracker", message: "New ticket", requestedSchema: { type: "object", properties, required } } as Parameters<typeof elicitationForm>[0]);

describe("a form an MCP server asks the person to fill in", () => {
  const ticket = {
    title: { type: "string", title: "Title", minLength: 3 },
    size: { type: "string", title: "Size", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }] },
    labels: { type: "array", title: "Labels", items: { enum: ["bug", "idea", "later"] }, maxItems: 2 },
    urgent: { type: "boolean", title: "Urgent" },
    hours: { type: "integer", title: "Hours", minimum: 1, maximum: 8 },
  };
  const TITLE = "New ticket\n\nTitle";
  const answers = { [TITLE]: "Broken door", Size: "Large", Labels: "bug, later", Urgent: "No", Hours: "2" };

  it("becomes a question for each field, and their answers the values the server wants", () => {
    const { questions, content } = form(ticket, ["title"])!;
    expect(questions).toMatchObject([
      { question: TITLE, options: [] },
      { question: "Size", options: [{ label: "Small" }, { label: "Large" }], custom: false, optional: true },
      { question: "Labels", options: [{ label: "bug" }, { label: "idea" }, { label: "later" }], multiSelect: true, custom: false, optional: true },
      { question: "Urgent", options: [{ label: "Yes" }, { label: "No" }], optional: true },
      { question: "Hours", options: [], optional: true },
    ]);
    expect(questions[0]!.optional).toBeUndefined();
    expect(content(answers)).toEqual({ title: "Broken door", size: "l", labels: ["bug", "later"], urgent: false, hours: 2 });
    expect(content({ [TITLE]: "Broken door" })).toEqual({ title: "Broken door" });
  });

  it.each([
    ["what it needs is left out", { [TITLE]: "" }],
    ["a text is too short", { [TITLE]: "No" }],
    ["a choice is none of the form's", { Size: "Medium" }],
    ["too many are picked", { Labels: "bug, idea, later" }],
    ["a number is out of range", { Hours: "9" }],
    ["a number is not a whole one", { Hours: "1.5" }],
  ])("does not go back when %s", (_why, change) => {
    expect(form(ticket, ["title"])!.content({ ...answers, ...change })).toBeNull();
  });

  it("names the choices in the question when a card cannot list them all, and takes no other", () => {
    const rooms = Array.from({ length: MAX_OPTIONS + 1 }, (_, index) => `Room ${index + 1}`);
    const { questions: [question], content } = form({ room: { type: "string", enum: rooms } }, ["room"])!;
    expect(question!.options).toEqual([]);
    expect(question!.question).toContain(rooms.at(-1));
    expect(content({ [question!.question]: rooms.at(-1)! })).toEqual({ room: rooms.at(-1) });
    expect(content({ [question!.question]: "Room 0" })).toBeNull();
  });

  it.each([
    ["a field for a secret", { api_key: { type: "string" } }],
    ["a field nobody may read back", { code: { type: "string", writeOnly: true } }],
    ["a form inside the form", { address: { type: "object", properties: {} } }],
    ["choices that are not text", { size: { enum: [1, 2] } }],
    ["two choices that read the same", { size: { oneOf: [{ const: "s", title: "Any" }, { const: "l", title: "Any" }] } }],
    ["a field name that is code", JSON.parse('{"__proto__":{"type":"string"}}')],
    ["more fields than a card holds", Object.fromEntries(Array.from({ length: MAX_QUESTIONS + 1 }, (_, index) => [`field${index}`, { type: "string" }]))],
  ])("is not shown with %s", (_what, properties) => {
    expect(form(properties)).toBeNull();
  });
});
