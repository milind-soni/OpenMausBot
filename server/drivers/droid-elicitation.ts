// Factory Droid AskUser elicitation (droid 0.238.0+): each question is `question_N` with `option_N` / `other`
// choices plus a `question_N_other` companion. Custom answers must go back as `other` and the companion text;
// any other value makes Droid cancel the tool as "cancelled by user".
import {
  askQuestionSummary,
  MAX_QUESTIONS,
  QUESTION_DISMISS_MESSAGE,
  questionAnswerPartsByQuestion,
  type AskQuestion,
  type AskQuestionOption,
} from "../../shared/ask-question.ts";
import type { AcpElicitationFormResult } from "./acp/elicitation.ts";
import {
  decodeMultiSelectAnswer,
  disambiguateMultiSelectChoices,
  fieldLimits,
  isSecretElicitationField,
  parseChoiceEntry,
  UNSAFE_FIELD,
  withinStringLimits,
  type ChoiceEntry,
  type ElicitationLimits,
} from "./mcp-elicitation-form.ts";

const QUESTION_ID = /^question_[1-9]\d*$/;
const OTHER = "other";

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function companionField(value: unknown): boolean {
  const field = plainRecord(value);
  if (!field || field.type !== "string") return false;
  if (field.enum || field.const !== undefined || field.oneOf || field.anyOf || field.allOf || field.$ref || field.properties || field.items) {
    return false;
  }
  return !isSecretElicitationField("other", field);
}

function choiceEntries(property: Record<string, unknown>): { entries: ChoiceEntry[]; multiSelect: boolean } | null {
  if (property.allOf || property.$ref || property.properties) return null;
  let raw: unknown;
  let multiSelect = false;
  if (property.type === "string") {
    if (property.items != null || property.enum != null || property.const !== undefined) return null;
    const hasOneOf = property.oneOf !== undefined && property.oneOf !== null;
    const hasAnyOf = property.anyOf !== undefined && property.anyOf !== null;
    if (Number(hasOneOf) + Number(hasAnyOf) !== 1) return null;
    raw = hasOneOf ? property.oneOf : property.anyOf;
  } else if (property.type === "array") {
    const items = plainRecord(property.items);
    if (!items || items.enum != null) return null;
    if (items.type !== undefined && items.type !== "string") return null;
    const hasAnyOf = items.anyOf !== undefined && items.anyOf !== null;
    const hasOneOf = items.oneOf !== undefined && items.oneOf !== null;
    if (Number(hasAnyOf) + Number(hasOneOf) !== 1) return null;
    raw = hasAnyOf ? items.anyOf : items.oneOf;
    multiSelect = true;
  } else {
    return null;
  }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const entries: ChoiceEntry[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const choice = parseChoiceEntry(entry);
    if (!choice || seen.has(choice.const)) return null;
    seen.add(choice.const);
    entries.push(choice);
  }
  if (!entries.some((entry) => entry.const === OTHER) || entries.every((entry) => entry.const === OTHER)) return null;
  return { entries, multiSelect };
}

interface ParsedDroidQuestion {
  id: string;
  otherId: string;
  multiSelect: boolean;
  labelToConst: ReadonlyMap<string, string>;
  questionLimits: ElicitationLimits;
  companionLimits: ElicitationLimits;
  itemLimits: ElicitationLimits;
  ask: AskQuestion;
}

function fitsAnswer(item: ParsedDroidQuestion, value: string | string[], other: unknown): boolean {
  if (Array.isArray(value)) {
    if (item.questionLimits.minItems !== undefined && value.length < item.questionLimits.minItems) return false;
    if (item.questionLimits.maxItems !== undefined && value.length > item.questionLimits.maxItems) return false;
    if (value.some((entry) => !withinStringLimits(item.itemLimits, entry))) return false;
  } else if (!withinStringLimits(item.questionLimits, value)) {
    return false;
  }
  return other === undefined || (typeof other === "string" && withinStringLimits(item.companionLimits, other));
}

export function parseDroidElicitationForm(params: Record<string, unknown>): AcpElicitationFormResult | null {
  if (params.mode !== undefined && params.mode !== "form") return null;
  const schema = plainRecord(params.requestedSchema);
  if (!schema || (schema.type !== undefined && schema.type !== "object")) return null;
  const properties = plainRecord(schema.properties);
  if (!properties) return null;

  const required = new Set<string>();
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return null;
    for (const name of schema.required) {
      if (typeof name !== "string" || !Object.hasOwn(properties, name)) return null;
      required.add(name);
    }
  }

  for (const [key, raw] of Object.entries(properties)) {
    if (!key.trim() || UNSAFE_FIELD.has(key)) return null;
    const record = plainRecord(raw);
    if (!record || isSecretElicitationField(key, record)) return null;
  }

  const questionIds = Object.keys(properties).filter((id) => QUESTION_ID.test(id));
  if (questionIds.length === 0 || questionIds.length > MAX_QUESTIONS) return null;
  if (Object.keys(properties).length !== questionIds.length * 2) return null;

  const parsed: ParsedDroidQuestion[] = [];
  for (const id of [...questionIds].sort((left, right) => Number(left.slice(9)) - Number(right.slice(9)))) {
    const property = plainRecord(properties[id]);
    const otherId = `${id}_other`;
    const companion = plainRecord(properties[otherId]);
    if (!property || !companionField(companion)) return null;
    const questionLimits = fieldLimits(property);
    const companionLimits = fieldLimits(companion!);
    const items = plainRecord(property.items);
    const itemLimits = items ? fieldLimits(items) : {};
    if (!questionLimits || !companionLimits || !itemLimits) return null;
    const choices = choiceEntries(property);
    if (!choices) return null;
    const rawOptions: Array<{ label: string; value: string; description?: string }> = [];
    const seenLabels = new Set<string>();
    for (const entry of choices.entries) {
      if (entry.const === OTHER) continue;
      const label = entry.title?.trim() || entry.const;
      if (seenLabels.has(label)) return null;
      seenLabels.add(label);
      rawOptions.push(entry.description && entry.description !== label ? { label, value: entry.const, description: entry.description } : { label, value: entry.const });
    }
    const disambiguated = choices.multiSelect ? disambiguateMultiSelectChoices(rawOptions) : null;
    const options: AskQuestionOption[] = disambiguated?.options ?? rawOptions.map((entry) =>
      entry.description && entry.description !== entry.label ? { label: entry.label, description: entry.description } : { label: entry.label });
    const labelToConst = disambiguated?.choiceValues ?? new Map(rawOptions.map((entry) => [entry.label, entry.value]));
    const title = text(property.title);
    const description = text(property.description);
    parsed.push({
      id,
      otherId,
      multiSelect: choices.multiSelect,
      labelToConst,
      questionLimits,
      companionLimits,
      itemLimits,
      ask: {
        question: description || title || id,
        header: title || `Question ${parsed.length + 1}`,
        ...(choices.multiSelect ? { multiSelect: true } : {}),
        options,
        ...(required.has(id) ? {} : { optional: true }),
      },
    });
  }

  const questions = parsed.map((item) => item.ask);
  if (new Set(questions.map((question) => question.question)).size !== questions.length) return null;

  return {
    questions,
    tool: "ask_user",
    summary: askQuestionSummary(questions),
    answered: (message: string): Record<string, unknown> | null => {
      if (!message || message === QUESTION_DISMISS_MESSAGE) return null;
      const answers = questionAnswerPartsByQuestion(message, questions);
      const content: Record<string, string | string[]> = {};
      for (const item of parsed) {
        const part = answers[item.ask.question];
        if (part === undefined) {
          if (required.has(item.id)) return null;
          continue;
        }
        if (item.multiSelect) {
          const selected: string[] = [];
          let other = "";
          if (part.picked) {
            for (const label of part.picked) {
              const value = item.labelToConst.get(label);
              if (value !== undefined && !selected.includes(value)) selected.push(value);
            }
            other = part.custom ?? "";
          } else {
            const decoded = decodeMultiSelectAnswer(part.text, item.ask.options.map((option) => option.label));
            for (const label of decoded.labels) {
              const value = item.labelToConst.get(label);
              if (value !== undefined && !selected.includes(value)) selected.push(value);
            }
            other = decoded.other ?? "";
          }
          if (other) {
            selected.push(OTHER);
            content[item.otherId] = other;
          }
          if (selected.length === 0) return null;
          content[item.id] = selected;
        } else {
          const trimmed = part.text.trim();
          const mapped = item.labelToConst.get(trimmed);
          if (mapped !== undefined) content[item.id] = mapped;
          else if (trimmed.length > 0) {
            content[item.id] = OTHER;
            content[item.otherId] = trimmed;
          } else return null;
        }
        if (!fitsAnswer(item, content[item.id] as string | string[], content[item.otherId])) return null;
      }
      return Object.keys(content).length > 0 ? content : null;
    },
  };
}
