// Antigravity `ask_question` elicitation adapter (`agy` 1.6.1+): folds `qN_other` companion text fields into
// single-select and multi-select `qN` questions, sorts `qN` numerically, promotes `property.title` into the prompt,
// disambiguates blank/colliding option titles, and round-trips 1-based `const` values back to the agent.
// Adapted from pingdotgg/t3code@6764796ffcc apps/server/src/provider/acp/AntigravityProtocol.ts:186-448,
// MIT License, Copyright (c) 2026 T3 Tools Inc. (full text in third_party/t3-code/LICENSE);
// modified: plain TypeScript targeting OpenMausBot's AskQuestion / QuestionCard wire contract.
import {
  askQuestionSummary,
  MAX_QUESTIONS,
  QUESTION_DISMISS_MESSAGE,
  questionAnswersByQuestion,
  type AskQuestion,
  type AskQuestionOption,
} from "../../shared/ask-question.ts";
import type { AcpElicitationFormResult } from "./acp/elicitation.ts";
import {
  decodeMultiSelectAnswer,
  disambiguateMultiSelectChoices,
  fieldLimits,
  isSecretElicitationField,
  MAX_ELICITATION_OPTIONS,
  MAX_ELICITATION_TOTAL_OPTION_CHARS,
  parseChoiceEntry,
  UNSAFE_FIELD,
  validateArrayItemsSchema,
  withinStringLimits,
  type ChoiceEntry,
  type ElicitationLimits,
} from "./mcp-elicitation-form.ts";

const ASK_QUESTION_ID = /^q\d+$/;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function otherFieldLimits(value: unknown): ElicitationLimits | null {
  const field = plainRecord(value);
  if (!field) return null;
  if (field.type !== "string" || field.title !== "Other") return null;
  if (field.enum || field.const !== undefined || field.oneOf || field.anyOf || field.allOf || field.$ref || field.properties || field.items) return null;
  if (isSecretElicitationField("other", field)) return null;
  const limits = fieldLimits(field);
  if (!limits || limits.minItems !== undefined || limits.maxItems !== undefined) return null;
  return limits;
}

function rawChoiceEntries(property: Record<string, unknown>): readonly ChoiceEntry[] | null {
  if (property.allOf || property.$ref || property.properties) return null;
  let entries: unknown;
  let itemLimits: ElicitationLimits | undefined;
  if (property.type === "string") {
    if (property.items != null || property.enum != null || property.const !== undefined) return null;
    const hasOneOf = property.oneOf !== undefined && property.oneOf !== null;
    const hasAnyOf = property.anyOf !== undefined && property.anyOf !== null;
    if (Number(hasOneOf) + Number(hasAnyOf) !== 1) return null;
    entries = hasOneOf ? property.oneOf : property.anyOf;
  } else if (property.type === "array") {
    if (property.oneOf != null || property.anyOf != null || property.enum != null || property.const !== undefined) return null;
    const items = plainRecord(property.items);
    const validatedLimits = items ? validateArrayItemsSchema(items) : null;
    if (!items || !validatedLimits || items.enum != null) return null;
    if (items.type !== undefined && items.type !== "string") return null;
    const hasAnyOf = items.anyOf !== undefined && items.anyOf !== null;
    const hasOneOf = items.oneOf !== undefined && items.oneOf !== null;
    if (Number(hasAnyOf) + Number(hasOneOf) !== 1) return null;
    entries = hasAnyOf ? items.anyOf : items.oneOf;
    itemLimits = validatedLimits;
  } else {
    return null;
  }
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_ELICITATION_OPTIONS) return null;
  const parsed: ChoiceEntry[] = [];
  const seenConst = new Set<string>();
  let totalChars = 0;
  for (const entry of entries) {
    const choice = parseChoiceEntry(entry);
    if (!choice || (itemLimits && !withinStringLimits(itemLimits, choice.const))) return null;
    totalChars += choice.const.length + (choice.title?.length ?? 0) + (choice.description?.length ?? 0);
    if (totalChars > MAX_ELICITATION_TOTAL_OPTION_CHARS) return null;
    if (seenConst.has(choice.const)) return null;
    seenConst.add(choice.const);
    parsed.push(choice);
  }
  return parsed;
}

/** Disambiguates blank, colliding, and multi-select comma-prefix `ask_question` labels while keeping text readable. */
function buildAskQuestionOptions(entries: readonly ChoiceEntry[], multiSelect: boolean): {
  options: AskQuestionOption[];
  labelToConst: Map<string, string>;
} {
  const baseLabels = entries.map((entry) => {
    const titled = entry.title?.trim();
    if (titled) return titled;
    const raw = entry.const.trim();
    return raw || JSON.stringify(entry.const);
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const used = new Set<string>();
  for (const label of baseLabels) {
    if (counts.get(label) === 1) used.add(label);
  }
  const resolved = entries.map((entry, index) => {
    const base = baseLabels[index]!;
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      let suffix = index + 1;
      label = `${base} (${suffix})`;
      while (used.has(label)) {
        suffix += 1;
        label = `${base} (${suffix})`;
      }
    }
    used.add(label);
    const description = entry.description?.trim();
    return { label, value: entry.const, ...(description ? { description } : {}) };
  });
  if (multiSelect) {
    const { options, choiceValues } = disambiguateMultiSelectChoices(resolved);
    return { options, labelToConst: choiceValues };
  }
  const labelToConst = new Map<string, string>();
  const options: AskQuestionOption[] = resolved.map((entry) => {
    labelToConst.set(entry.label, entry.value);
    return entry.description && entry.description !== entry.label
      ? { label: entry.label, description: entry.description }
      : { label: entry.label };
  });
  return { options, labelToConst };
}

interface ParsedAntigravityQuestion {
  id: string;
  otherId?: string;
  otherLimits?: ElicitationLimits;
  stringLimits?: ElicitationLimits;
  multiSelect: boolean;
  emptyWhenOmitted: boolean;
  labelToConst: ReadonlyMap<string, string>;
  minItems: number;
  maxItems: number;
  ask: AskQuestion;
}

/**
 * Extracts an Antigravity `ask_question` elicitation form (`qN` + optional `qN_other` companion fields).
 * Returns null for non-`ask_question` forms (allowing fallback to generic MCP elicitation) or invalid/unsafe schemas.
 */
export function parseAntigravityElicitationForm(params: Record<string, unknown>): AcpElicitationFormResult | null {
  if (params.mode !== undefined && params.mode !== "form") return null;
  const schema = plainRecord(params.requestedSchema);
  if (!schema || (schema.type !== undefined && schema.type !== "object")) return null;
  const properties = plainRecord(schema.properties);
  if (!properties) return null;

  const allEntries = Object.entries(properties);
  if (allEntries.length === 0) return null;

  const required = new Set<string>();
  if (schema?.required !== undefined) {
    if (!Array.isArray(schema.required)) return null;
    for (const name of schema.required) {
      if (typeof name !== "string" || !Object.hasOwn(properties, name)) return null;
      required.add(name);
    }
  }

  for (const [key, raw] of allEntries) {
    if (!key.trim() || UNSAFE_FIELD.has(key)) return null;
    const record = plainRecord(raw);
    if (!record || isSecretElicitationField(key, record)) return null;
  }

  const foldedOtherLimits = new Map<string, ElicitationLimits>();
  for (const [id, raw] of allEntries) {
    if (!ASK_QUESTION_ID.test(id)) continue;
    const property = plainRecord(raw);
    if (!property || !rawChoiceEntries(property)) continue;
    const otherId = `${id}_other`;
    if (Object.hasOwn(properties, otherId)) {
      const limits = otherFieldLimits(properties[otherId]);
      if (limits) foldedOtherLimits.set(otherId, limits);
    }
  }

  const visibleIds = Object.keys(properties).filter((id) => !foldedOtherLimits.has(id));
  if (visibleIds.length === 0 || visibleIds.length > MAX_QUESTIONS) return null;
  if (!visibleIds.every((id) => ASK_QUESTION_ID.test(id))) return null;

  const sortedIds = [...visibleIds].sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)));
  const parsedQuestions: ParsedAntigravityQuestion[] = [];

  for (const [index, id] of sortedIds.entries()) {
    const property = plainRecord(properties[id]);
    if (!property) return null;
    const entries = rawChoiceEntries(property);
    if (!entries) return null;
    const limits = fieldLimits(property);
    if (!limits) return null;

    const multiSelect = property.type === "array";
    if (!multiSelect && (limits.minItems !== undefined || limits.maxItems !== undefined)) return null;
    const minItems = multiSelect ? (limits.minItems ?? 0) : 0;
    const maxItems = multiSelect ? (limits.maxItems ?? Infinity) : Infinity;
    if (multiSelect && (maxItems === 0 || minItems > maxItems || minItems > entries.length)) return null;

    const { options, labelToConst } = buildAskQuestionOptions(entries, multiSelect);
    const title = text(property.title);
    const description = text(property.description);
    let questionText: string;
    let header: string;
    if (title && !description) {
      questionText = title;
      header = `Question ${index + 1}`;
    } else if (title && description) {
      questionText = description;
      header = title.slice(0, 120);
    } else {
      questionText = description || id;
      header = `Question ${index + 1}`;
    }

    const otherKey = `${id}_other`;
    const otherLimits = foldedOtherLimits.get(otherKey);
    const otherId = otherLimits !== undefined ? otherKey : undefined;
    const emptyWhenOmitted = multiSelect && required.has(id) && minItems === 0;
    const askOptional = !required.has(id) || (emptyWhenOmitted && !(otherId && required.has(otherId)));
    const ask: AskQuestion = {
      question: questionText,
      header,
      ...(multiSelect ? { multiSelect: true } : {}),
      options,
      ...(otherId ? {} : { custom: false as const }),
      ...(askOptional ? { optional: true } : {}),
    };

    parsedQuestions.push({
      id,
      otherId,
      otherLimits,
      stringLimits: multiSelect ? undefined : limits,
      multiSelect,
      emptyWhenOmitted,
      labelToConst,
      minItems,
      maxItems,
      ask,
    });
  }

  const questions = parsedQuestions.map((item) => item.ask);
  // QuestionCard keys answers by question text; colliding prompts cannot be told apart.
  if (new Set(questions.map((q) => q.question)).size !== questions.length) return null;

  return {
    questions,
    tool: "ask_user",
    summary: askQuestionSummary(questions),
    answered: (message: string): Record<string, unknown> | null => {
      if (!message || message === QUESTION_DISMISS_MESSAGE) return null;
      const answers = questionAnswersByQuestion(message, questions);
      const hasAnyAnswer = Object.keys(answers).length > 0;
      const content: Record<string, string | string[]> = {};
      for (const item of parsedQuestions) {
        const raw = answers[item.ask.question];
        if (raw === undefined) {
          if (item.otherId && required.has(item.otherId)) return null;
          if (item.emptyWhenOmitted) {
            if (!hasAnyAnswer) return null;
            content[item.id] = [];
            continue;
          }
          if (required.has(item.id)) return null;
          continue;
        }
        if (item.multiSelect) {
          const { labels, other } = decodeMultiSelectAnswer(
            raw,
            item.ask.options.map((option) => option.label),
          );
          const selected: string[] = [];
          for (const label of labels) {
            const constValue = item.labelToConst.get(label);
            if (constValue !== undefined && !selected.includes(constValue)) selected.push(constValue);
          }
          if (other) {
            if (!item.otherId || !withinStringLimits(item.otherLimits, other)) return null;
            content[item.otherId] = other;
          }
          if (selected.length > 0) {
            if (selected.length < item.minItems || selected.length > item.maxItems) return null;
            content[item.id] = selected;
          } else if (other) {
            if (item.emptyWhenOmitted) content[item.id] = [];
          } else {
            return null;
          }
          if (required.has(item.id) && !Object.hasOwn(content, item.id)) return null;
        } else {
          const trimmed = raw.trim();
          const mapped = item.labelToConst.get(trimmed);
          if (mapped !== undefined) {
            if (!withinStringLimits(item.stringLimits, mapped)) return null;
            content[item.id] = mapped;
          } else if (trimmed.length > 0) {
            if (!item.otherId || !withinStringLimits(item.otherLimits, trimmed)) return null;
            content[item.otherId] = trimmed;
          } else {
            return null;
          }
          if (required.has(item.id) && !Object.hasOwn(content, item.id) && !(item.otherId && Object.hasOwn(content, item.otherId))) {
            return null;
          }
        }
        if (item.otherId && required.has(item.otherId) && !Object.hasOwn(content, item.otherId)) return null;
      }
      return Object.keys(content).length > 0 ? content : null;
    },
  };
}
