import { MAX_QUESTIONS, QUESTION_DISMISS_MESSAGE, pickedOptionLabels, questionAnswersByQuestion, type AskQuestion } from "../../shared/ask-question.ts";
import type { AcpQuestionRequest } from "./acp/question-requests.ts";
import { elicitationForm, type ElicitationField } from "./mcp-elicitation-form.ts";

const QUESTION_KEY = /^q(\d+)$/;
const OTHER_KEY = /^q(\d+)_other$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function otherKey(name: string): string {
  return `${name}_other`;
}

interface QuestionEntry {
  field: ElicitationField;
  other?: ElicitationField;
  number: number;
}

function schemaAndMessage(params: unknown): { schema: unknown; message: string; mode: unknown } | null {
  const raw = record(params);
  if (!raw) return null;
  const nested = record(raw.request);
  const source = nested ?? raw;
  const schema = source.requestedSchema ?? raw.requestedSchema;
  const mode = source.mode ?? raw.mode ?? "form";
  return {
    schema,
    message: text(source.message ?? raw.message),
    mode,
  };
}

function requiredNames(schema: unknown): Set<string> {
  const required = record(schema)?.required;
  return new Set(Array.isArray(required) ? required.filter((name): name is string => typeof name === "string") : []);
}

function entriesFor(fields: readonly ElicitationField[]): QuestionEntry[] | null {
  const byName = new Map(fields.map((field) => [field.name, field]));
  const entries: QuestionEntry[] = [];
  const numbers = new Set<number>();
  for (const field of fields) {
    const match = QUESTION_KEY.exec(field.name);
    if (match) {
      const number = Number(match[1]);
      if (!Number.isInteger(number) || numbers.has(number)) return null;
      numbers.add(number);
      const other = byName.get(otherKey(field.name));
      if (other && (other.kind !== "string" || other.multiSelect || other.choices)) return null;
      if (field.kind !== "string" || !field.choices?.length) return null;
      entries.push({ field, ...(other ? { other } : {}), number });
      continue;
    }
    if (OTHER_KEY.test(field.name)) {
      const base = field.name.slice(0, -"_other".length);
      if (!byName.has(base)) return null;
      continue;
    }
    return null;
  }
  if (!entries.length || entries.length > MAX_QUESTIONS) return null;
  return entries.sort((left, right) => left.number - right.number);
}

function propertyFor(schema: unknown, name: string): Record<string, unknown> | undefined {
  const properties = record(record(schema)?.properties);
  return record(properties?.[name]);
}

function questionFor(
  entry: QuestionEntry,
  index: number,
  schema: unknown,
  message: string,
  required: ReadonlySet<string>,
  usedText: Set<string>,
): AskQuestion {
  const property = propertyFor(schema, entry.field.name);
  const description = text(property?.description);
  const title = text(property?.title).slice(0, 120);
  let question = description || title || message || entry.field.name;
  if (usedText.has(question)) question = `${question} (${entry.field.name})`;
  usedText.add(question);
  const otherRequired = Boolean(entry.other && required.has(entry.other.name));
  const requiredAnswer = required.has(entry.field.name) || otherRequired;
  const header = title || entry.field.ask.header || `Question ${index + 1}`;
  return {
    question,
    header,
    ...(entry.field.multiSelect ? { multiSelect: true } : {}),
    options: entry.field.ask.options,
    ...(entry.other ? {} : entry.field.ask.custom === false ? { custom: false as const } : {}),
    ...(requiredAnswer ? {} : { optional: true }),
  };
}

function valueAt(field: ElicitationField, label: string): string | undefined {
  const index = field.choices?.findIndex((choice) => choice.trim() === label) ?? -1;
  if (index < 0) return undefined;
  return field.values?.[index] ?? field.choices?.[index];
}

function answerFor(
  entry: QuestionEntry,
  question: AskQuestion,
  answer: string,
  required: ReadonlySet<string>,
  content: Record<string, unknown>,
): boolean {
  const parsed = pickedOptionLabels(answer, question);
  const failIfMissing = () => {
    const otherRequired = Boolean(entry.other && required.has(entry.other.name));
    if (entry.other && otherRequired && !Object.hasOwn(content, entry.other.name)) return false;
    if (!required.has(entry.field.name)) return true;
    return Object.hasOwn(content, entry.field.name) || Boolean(entry.other && Object.hasOwn(content, entry.other.name));
  };
  if (question.multiSelect) {
    const values: string[] = [];
    for (const label of parsed.labels) {
      const value = valueAt(entry.field, label);
      if (value === undefined) return false;
      if (!values.includes(value)) values.push(value);
    }
    if (values.length) content[entry.field.name] = values;
    if (parsed.other !== undefined) {
      if (!entry.other) return false;
      content[entry.other.name] = parsed.other;
    }
    return failIfMissing();
  }
  if (parsed.labels.length === 1) {
    const value = valueAt(entry.field, parsed.labels[0]!);
    if (value === undefined) return false;
    content[entry.field.name] = value;
  } else if (parsed.other !== undefined) {
    if (!entry.other) return false;
    content[entry.other.name] = parsed.other;
  } else if (required.has(entry.field.name)) {
    return false;
  }
  return failIfMissing();
}

function parse(params: unknown): ReturnType<AcpQuestionRequest["parse"]> {
  const form = schemaAndMessage(params);
  if (!form || form.mode !== "form") return null;
  const fields = elicitationForm(form.schema);
  if (!fields) return null;
  const entries = entriesFor(fields);
  if (!entries) return null;
  const required = requiredNames(form.schema);
  const usedText = new Set<string>();
  const questions = entries.map((entry, index) => questionFor(entry, index, form.schema, form.message, required, usedText));
  return {
    questions,
    answered(message) {
      if (message === QUESTION_DISMISS_MESSAGE) return null;
      const answers = questionAnswersByQuestion(message, questions);
      const content: Record<string, unknown> = {};
      for (const [index, entry] of entries.entries()) {
        const answer = answers[questions[index]!.question];
        if (answer === undefined) {
          if (required.has(entry.field.name) || Boolean(entry.other && required.has(entry.other.name))) return null;
          continue;
        }
        if (!answerFor(entry, questions[index]!, answer, required, content)) return null;
      }
      return Object.keys(content).length ? { action: "accept", content } : null;
    },
  };
}

export function antigravityElicitationRequest(): AcpQuestionRequest {
  return {
    declinable: true,
    cancelled: { action: "cancel" },
    parse,
  };
}
