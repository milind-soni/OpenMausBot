// Copilot's questions, its own and those an MCP server puts through it, as OpenMausBot's question card.
import type { ElicitationContext, UserInputRequest } from "@microsoft/copilot-sdk";
import { MAX_OPTIONS, MAX_QUESTION_TEXT, MAX_QUESTIONS, pickedOptionLabels, type AskQuestion } from "../../../shared/ask-question.ts";
import { redactSecretsInText } from "../../../shared/redact.ts";

const MAX_LABEL = 120;
/** A server's form is not a place to type a credential into. */
const SECRET_FIELD = /token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key|access[-_]?key/i;
const UNSAFE_FIELD = new Set(["__proto__", "constructor", "prototype"]);

export type FormValue = string | number | boolean | string[];

export interface CopilotForm {
  questions: AskQuestion[];
  /** The form's values from the card's answers by question text; null when they do not fit the form. */
  content(answers: Record<string, string>): Record<string, FormValue> | null;
}

interface Choice { value: string; label: string }

interface Field {
  name: string;
  ask: AskQuestion;
  read(answer: string): FormValue | undefined;
}

const words = (value: unknown) => typeof value === "string" ? value.trim() : "";
const asLabel = (text: string) => redactSecretsInText(text.trim()).slice(0, MAX_LABEL).trim();

const CUT = "\n… (too long to show in full)";
/** A question as its card will show it: an answer comes back under exactly the text that was shown. */
function asShown(text: string): string {
  const whole = redactSecretsInText(text.trim());
  return whole.length > MAX_QUESTION_TEXT ? whole.slice(0, MAX_QUESTION_TEXT - CUT.length).trimEnd() + CUT : whole || "GitHub Copilot needs your input";
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function choicesOf(field: Record<string, unknown>): Choice[] | null {
  const titled = Array.isArray(field.oneOf) ? field.oneOf : Array.isArray(field.anyOf) ? field.anyOf : null;
  const names = Array.isArray(field.enumNames) ? field.enumNames : [];
  const found = titled
    ? titled.map((entry) => ({ value: record(entry)?.const, label: words(record(entry)?.title) }))
    : Array.isArray(field.enum) ? field.enum.map((value, index) => ({ value, label: words(names[index]) })) : null;
  if (!found?.length || found.some(({ value }) => typeof value !== "string")) return null;
  const choices = (found as Choice[]).map(({ value, label }) => ({ value, label: asLabel(label || value) || "(empty)" }));
  return new Set(choices.map(({ label }) => label)).size === choices.length ? choices : null;
}

const within = (value: number, low: unknown, high: unknown) =>
  (typeof low !== "number" || value >= low) && (typeof high !== "number" || value <= high);

/** Reads one schema field, or null when a card cannot collect it. `ownWords`: an answer outside the list still counts. */
function field(name: string, schema: Record<string, unknown>, ask: Omit<AskQuestion, "options">, ownWords: boolean): Field | null {
  if (schema.type === "array") {
    const choices = choicesOf(record(schema.items) ?? {});
    if (!choices || choices.length > MAX_OPTIONS) return null;
    const question: AskQuestion = { ...ask, multiSelect: true, options: choices.map(({ label }) => ({ label })), ...(ownWords ? {} : { custom: false }) };
    return {
      name, ask: question,
      read: (answer) => {
        const { labels, other } = pickedOptionLabels(answer, question);
        if (other && !ownWords) return undefined;
        const values = [...labels.map((label) => choices.find((choice) => choice.label === label)!.value), ...(other ? [other] : [])];
        return within(values.length, schema.minItems, schema.maxItems) ? values : undefined;
      },
    };
  }
  if (schema.type === "boolean") {
    return { name, ask: { ...ask, options: [{ label: "Yes" }, { label: "No" }], custom: false }, read: (answer) => answer === "Yes" ? true : answer === "No" ? false : undefined };
  }
  if (schema.type === "number" || schema.type === "integer") {
    return {
      name, ask: { ...ask, options: [] },
      read: (answer) => {
        const value = Number(answer.replace(",", "."));
        return answer.trim() && Number.isFinite(value) && (schema.type === "number" || Number.isInteger(value)) && within(value, schema.minimum, schema.maximum) ? value : undefined;
      },
    };
  }
  if (schema.type !== undefined && schema.type !== "string") return null;
  const choices = choicesOf(schema);
  if (choices) {
    // More values than a card can list are typed instead, checked against the list.
    const listed = choices.length <= MAX_OPTIONS;
    const question: AskQuestion = listed
      ? { ...ask, options: choices.map(({ label }) => ({ label })), ...(ownWords ? {} : { custom: false }) }
      : { ...ask, question: asShown(`${ask.question}\n${choices.map(({ label }) => label).join(", ")}`), options: [] };
    return {
      name, ask: question,
      read: (answer) => choices.find(({ value, label }) => label === answer || value === answer)?.value ?? (ownWords ? answer : undefined),
    };
  }
  if (schema.enum !== undefined || schema.oneOf !== undefined || schema.anyOf !== undefined) return null;
  return { name, ask: { ...ask, options: [] }, read: (answer) => within([...answer].length, schema.minLength, schema.maxLength) ? answer : undefined };
}

/** The form behind an elicitation, or null when a card cannot collect it. An empty form has no questions. */
export function elicitationForm(request: Pick<ElicitationContext, "message" | "requestedSchema" | "elicitationSource">): CopilotForm | null {
  const schema = record(request.requestedSchema);
  const properties = record(schema?.properties);
  if (!properties) return request.requestedSchema === undefined ? { questions: [], content: () => ({}) } : null;
  const fromServer = Boolean(request.elicitationSource);
  const names = Object.keys(properties);
  const required = new Set((Array.isArray(schema?.required) ? schema.required : []).filter((name) => typeof name === "string"));
  if (names.length > MAX_QUESTIONS || [...required].some((name) => !Object.hasOwn(properties, name))) return null;
  const message = request.message.trim();
  const fields: Field[] = [];
  const taken = new Set<string>();
  for (const name of names) {
    const shape = record(properties[name]);
    if (!shape || UNSAFE_FIELD.has(name) || (fromServer && (SECRET_FIELD.test(name) || shape.writeOnly === true))) return null;
    const title = words(shape.title), description = words(shape.description);
    const only = names.length === 1;
    // Copilot writes a single question as the message, and leaves its one field without words.
    let question = only ? [message, description && description !== message ? description : ""].filter(Boolean).join("\n") || title || name : description || title || name;
    if (!only && fields.length === 0 && message && message !== question) question = `${message}\n\n${question}`;
    question = asShown(question);
    // The name goes first, where a cut cannot take it away.
    if (taken.has(question)) question = asShown(`${name}: ${question}`);
    const header = only ? "" : title;
    // Copilot leaves `required` out of its own questions, which all want an answer.
    const optional = fromServer ? !required.has(name) : required.size > 0 && !required.has(name);
    const built = field(name, shape, { question, ...(header ? { header: asLabel(header) } : {}), ...(optional ? { optional: true } : {}) }, !fromServer);
    if (!built) return null;
    taken.add(question);
    fields.push(built);
  }
  return {
    questions: fields.map(({ ask }) => ask),
    content: (answers) => {
      const content: Record<string, FormValue> = {};
      for (const { name, ask, read } of fields) {
        const answer = answers[ask.question]?.trim();
        if (!answer) {
          if (required.has(name)) return null;
          continue;
        }
        const value = read(answer);
        if (value === undefined) return null;
        content[name] = value;
      }
      return content;
    },
  };
}

export interface CopilotUserInput {
  question: AskQuestion;
  /** Maps a unique displayed choice label back to its original value; null when the label is ambiguous. */
  answer(raw: string): { answer: string; wasFreeform: boolean } | null;
}

export function userInputPrompt(request: Pick<UserInputRequest, "question" | "choices" | "allowFreeform">): CopilotUserInput {
  const byLabel = new Map<string, Set<string>>();
  for (const choice of request.choices ?? []) {
    const label = asLabel(choice);
    if (!label) continue;
    let originals = byLabel.get(label);
    if (!originals) {
      if (byLabel.size >= MAX_OPTIONS) continue;
      originals = new Set<string>();
      byLabel.set(label, originals);
    }
    originals.add(choice);
  }
  const labels = [...byLabel.keys()];
  const question: AskQuestion = {
    question: asShown(request.question),
    options: labels.map((label) => ({ label })),
    ...(labels.length && request.allowFreeform === false ? { custom: false as const } : {}),
  };
  const exactChoices = new Set(request.choices ?? []);
  return {
    question,
    answer: (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return { answer: "The user skipped this question.", wasFreeform: true };
      const mapped = byLabel.get(trimmed);
      if (mapped) {
        if (mapped.size === 1) return { answer: [...mapped][0]!, wasFreeform: false };
        if (exactChoices.has(trimmed)) return { answer: trimmed, wasFreeform: false };
        return null;
      }
      return { answer: trimmed, wasFreeform: !exactChoices.has(trimmed) };
    },
  };
}

export function userInputQuestion(request: Pick<UserInputRequest, "question" | "choices" | "allowFreeform">): AskQuestion {
  return userInputPrompt(request).question;
}

const ALLOW = "Allow";

/** A yes or no only a person may give. */
export function consentQuestion(text: string): AskQuestion {
  return { question: asShown(text), options: [{ label: ALLOW }, { label: "Don't allow" }], custom: false };
}

export function consented(question: AskQuestion, answers: Record<string, string> | null): boolean {
  return answers?.[question.question]?.trim() === ALLOW;
}
