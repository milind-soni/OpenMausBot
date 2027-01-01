import { describe, expect, it } from "vitest";
import { MAX_OPTIONS, MAX_QUESTION_TEXT, MAX_QUESTIONS, parseAskQuestions, type AskQuestion } from "../../../shared/ask-question.ts";
import { consented, consentQuestion, elicitationForm, userInputPrompt, userInputQuestion } from "./questions.ts";

const form = (properties: Record<string, unknown>, required: string[] = []) =>
  elicitationForm({ elicitationSource: "tracker", message: "New ticket", requestedSchema: { type: "object", properties, required } } as Parameters<typeof elicitationForm>[0]);

describe("a question's card, whose answer comes back under the text it showed", () => {
  const LONG = `  ${"Which of these? ".repeat(MAX_QUESTION_TEXT / 10)}`;
  /** The text the chat shows: its reader trims and cuts what is too long for a card. */
  function shown(questions: AskQuestion[]): string[] {
    const read = parseAskQuestions({ questions })!;
    expect(read).toEqual(questions);
    return read.map(({ question }) => question);
  }

  it.each(["\nDeploy now?\n", LONG, "  "])("takes the answer to %j", (text) => {
    const consent = consentQuestion(text), own = userInputQuestion({ question: text, choices: [" Yes ", "x".repeat(200), " "] });
    expect(consented(consent, { [shown([consent])[0]!]: "Allow" })).toBe(true);
    expect(shown([own])[0]).toBeTruthy();
    const single = elicitationForm({ message: text, requestedSchema: { type: "object", properties: { answer: { type: "string" } } } } as Parameters<typeof elicitationForm>[0])!;
    expect(single.content({ [shown(single.questions)[0]!]: "Oslo" })).toEqual({ answer: "Oslo" });
  });

  it("says that a text was cut", () => {
    expect(consentQuestion(LONG).question).toMatch(/Which of these.*\n… \(too long to show in full\)$/s);
    expect(consentQuestion("Deploy now?").question).toBe("Deploy now?");
  });

  it("masks credentials before shortening questions and choice labels and maps the displayed label to its value", () => {
    const secret = "sk-" + "x".repeat(48);
    const question = "q".repeat(MAX_QUESTION_TEXT - 40) + " " + secret;
    const label = "l".repeat(109) + " " + secret;
    const own = userInputQuestion({ question, choices: [label] });
    const consent = consentQuestion(question);
    const fields = form({ color: { type: "string", oneOf: [{ const: "blue", title: label }] } })!;
    const displayed = own.options[0]!.label;
    expect(displayed).toBe("l".repeat(109) + " «redacted");
    expect(consent.question).toBe(own.question);
    expect(own.question).toContain("«redacted");
    expect(JSON.stringify([own, consent, fields.questions])).not.toContain("sk-x");
    expect(fields.questions[0]!.options[0]!.label).toBe(displayed);
    expect(fields.content({ [fields.questions[0]!.question]: displayed })).toEqual({ color: "blue" });

    const single = userInputPrompt({ question: "Which token?", choices: [`use ${secret}`, "cancel"] });
    const maskedLabel = single.question.options[0]!.label;
    expect(maskedLabel).toContain("«redacted");
    expect(single.answer(maskedLabel)).toEqual({ answer: `use ${secret}`, wasFreeform: false });
    expect(single.answer("custom reply")).toEqual({ answer: "custom reply", wasFreeform: true });

    const ambiguous = userInputPrompt({
      question: "Which token?",
      choices: ["sk-" + "a".repeat(32), "sk-" + "b".repeat(32), "safe"],
    });
    expect(ambiguous.answer(ambiguous.question.options[0]!.label)).toBeNull();
    expect(ambiguous.answer("safe")).toEqual({ answer: "safe", wasFreeform: false });
    expect(ambiguous.answer("free text")).toEqual({ answer: "free text", wasFreeform: true });

    const truncatedCollision = userInputPrompt({
      question: "Which long choice?",
      choices: ["a".repeat(120), `${"a".repeat(120)}b`],
    });
    expect(truncatedCollision.question.options).toEqual([{ label: "a".repeat(120) }]);
    expect(truncatedCollision.answer("a".repeat(120))).toBeNull();
  });

  it("tells fields with the same words apart, however long those are", () => {
    for (const description of ["Date", LONG]) {
      const { questions, content } = form({ from: { type: "string", description }, to: { type: "string", description }, back: { type: "string", description } })!;
      const [from, to, back] = shown(questions);
      expect(new Set([from, to, back]).size).toBe(3);
      expect(content({ [from!]: "1 May", [to!]: "2 May", [back!]: "3 May" })).toEqual({ from: "1 May", to: "2 May", back: "3 May" });
    }
  });
});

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
