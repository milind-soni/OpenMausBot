// A flat MCP elicitation schema (the spec's string, number, integer, boolean, enum, titled oneOf/anyOf and
// multi-select array fields) as the fields a question card collects, and a card's answer read back into the
// schema's own types.
// Titled choice disambiguation and array multi-select parsing adapted from pingdotgg/t3code@6764796ffcc
// packages/provider-acp/src/server/elicitationForm.ts, MIT License, Copyright (c) 2026 T3 Tools Inc.
// (full text in third_party/t3-code/LICENSE); modified: plain TypeScript with OpenMausBot AskQuestion and limits.
import {
  MAX_QUESTIONS,
  pickedOptionLabels,
  QUESTION_DISMISS_MESSAGE,
  questionAnswersByQuestion,
  type AskQuestion,
  type AskQuestionOption,
} from "../../shared/ask-question.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { RequestOutcome } from "../contracts.ts";
import type { CodexAsk } from "./codex-questions.ts";

/** Anything that names a credential stays declined: an elicitation is not a field to type a secret into. */
export const SECRET_FIELD = /token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key|access[-_]?key/i;
export const UNSAFE_FIELD = new Set(["__proto__", "constructor", "prototype"]);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function isSecretElicitationField(name: string, field: Record<string, unknown>): boolean {
  return SECRET_FIELD.test(name) || field.writeOnly === true || SECRET_FIELD.test(text(field.format));
}

/** One schema field and the question that collects it. */
export interface ElicitationField {
  name: string;
  kind: "string" | "number" | "integer" | "boolean" | "array";
  /** The values a string or array field accepts, when it is a plain enum. */
  choices?: readonly string[];
  /** Maps displayed option label to schema `const` value for titled `oneOf` / `anyOf` choices. */
  choiceValues?: ReadonlyMap<string, string>;
  /** The JSON Schema bounds the answer must stay inside before it is sent as accepted. */
  limits?: ElicitationLimits;
  ask: AskQuestion;
}

export interface ElicitationLimits {
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
}

/** A pattern the card may run synchronously: flat atoms, at most one unbounded quantifier, no nesting or alternation. */
function safePattern(pattern: string): boolean {
  if (pattern.length > 200 || /[()|]/.test(pattern) || /\\[1-9]/.test(pattern)) return false;
  const unbounded = pattern.match(/(?<!\\)[*+]|\{\d+,\}/g)?.length ?? 0;
  return unbounded <= 1;
}

/** A constraint the schema states but a card cannot enforce is not guessed around: the form is declined. */
export function fieldLimits(field: Record<string, unknown>): ElicitationLimits | null {
  const limits: ElicitationLimits = {};
  for (const key of ["minimum", "maximum"] as const) {
    const raw = field[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    limits[key] = raw;
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    const raw = field[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
    limits[key] = raw;
  }
  if (field.pattern !== undefined) {
    if (typeof field.pattern !== "string" || !safePattern(field.pattern)) return null;
    try { new RegExp(field.pattern); } catch { return null; }
    limits.pattern = field.pattern;
  }
  return limits;
}

function plainEnumChoices(entries: unknown): string[] | null {
  if (!Array.isArray(entries) || !entries.length) return null;
  const choices = entries.filter((value): value is string => typeof value === "string");
  if (choices.length !== entries.length) return null;
  // The card hands back a trimmed label, so blank or colliding trimmed choices cannot be told apart.
  if (choices.some((choice) => !choice.trim())) return null;
  if (new Set(choices.map((choice) => choice.trim())).size !== choices.length) return null;
  return choices;
}

function titledChoiceOptions(
  entries: unknown,
): { options: AskQuestionOption[]; choiceValues: Map<string, string> } | null {
  if (!Array.isArray(entries) || !entries.length) return null;
  const raw: Array<{ constValue: string; label: string; description?: string }> = [];
  const seenConst = new Set<string>();
  for (const entry of entries) {
    const record = plainRecord(entry);
    if (!record || typeof record.const !== "string") return null;
    if (record.title !== undefined && typeof record.title !== "string") return null;
    if (record.description !== undefined && typeof record.description !== "string") return null;
    if (seenConst.has(record.const)) return null;
    seenConst.add(record.const);
    const label = text(record.title) || text(record.const) || JSON.stringify(record.const);
    const description = text(record.description) || undefined;
    raw.push({ constValue: record.const, label, ...(description ? { description } : {}) });
  }
  const counts = new Map<string, number>();
  for (const item of raw) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
  let resolved = raw.map((item) => {
    const label = counts.get(item.label) === 1 ? item.label : JSON.stringify(item.constValue);
    return { ...item, label };
  });
  if (new Set(resolved.map((item) => item.label)).size !== resolved.length) {
    resolved = raw.map((item) => ({ ...item, label: JSON.stringify(item.constValue) }));
  }
  if (new Set(resolved.map((item) => item.label)).size !== resolved.length) return null;
  const choiceValues = new Map<string, string>();
  const options: AskQuestionOption[] = [];
  for (const item of resolved) {
    if (!item.label.trim()) return null;
    choiceValues.set(item.label, item.constValue);
    options.push(
      item.description && item.description !== item.label
        ? { label: item.label, description: item.description }
        : { label: item.label },
    );
  }
  return { options, choiceValues };
}

function arrayItemsOptions(
  rawItems: unknown,
): { options: AskQuestionOption[]; choices?: string[]; choiceValues?: Map<string, string> } | null {
  const items = plainRecord(rawItems);
  if (!items || items.allOf || items.$ref || items.properties || items.items) return null;
  const hasEnum = items.enum !== undefined && items.enum !== null;
  const hasOneOf = items.oneOf !== undefined && items.oneOf !== null;
  const hasAnyOf = items.anyOf !== undefined && items.anyOf !== null;
  if (Number(hasEnum) + Number(hasOneOf) + Number(hasAnyOf) !== 1) return null;
  if (hasEnum) {
    if (items.type !== "string") return null;
    const choices = plainEnumChoices(items.enum);
    return choices ? { options: choices.map((label) => ({ label: label.trim() })), choices } : null;
  }
  if (items.type !== undefined && items.type !== "string") return null;
  const titled = titledChoiceOptions(hasAnyOf ? items.anyOf : items.oneOf);
  return titled ? { options: titled.options, choiceValues: titled.choiceValues } : null;
}

/**
 * The flat schema as questions, or null when it is outside what a card can collect: nested shapes, types the spec
 * does not allow, a credential, too many fields, a required name with no property, two fields the card cannot tell
 * apart, or a constraint the card cannot enforce.
 */
export function elicitationForm(schema: unknown): ElicitationField[] | null {
  const requested = plainRecord(schema);
  const properties = plainRecord(requested?.properties);
  if (!properties) return null;
  const entries = Object.entries(properties);
  if (!entries.length || entries.length > MAX_QUESTIONS) return null;
  const required: string[] = Array.isArray(requested?.required)
    ? requested.required.filter((name: unknown): name is string => typeof name === "string")
    : [];
  if (required.some((name) => !Object.hasOwn(properties, name))) return null;
  const fields: ElicitationField[] = [];
  for (const [name, raw] of entries) {
    if (!name.trim() || UNSAFE_FIELD.has(name)) return null;
    const field = plainRecord(raw);
    if (!field) return null;
    if (field.allOf || field.$ref || field.properties) return null;
    // JSON Schema marks secrets two ways the name alone does not always show.
    if (isSecretElicitationField(name, field)) return null;
    const limits = fieldLimits(field);
    if (!limits) return null;
    const description = text(field.description);
    const labelName = name.trim();
    const header = text(field.title).slice(0, 120);
    const base = {
      question: description ? `${labelName}: ${description}` : labelName,
      ...(header ? { header } : {}),
      ...(required.includes(name) ? {} : { optional: true }),
    };
    const options = (labels: readonly string[]): AskQuestion => ({
      ...base,
      options: labels.map((label) => ({ label })),
      // Only the offered values are valid for the schema, so the card offers no free text.
      custom: false,
    });
    const limitsOf = Object.keys(limits).length ? { limits } : {};
    const hasEnum = field.enum !== undefined && field.enum !== null;
    const hasOneOf = field.oneOf !== undefined && field.oneOf !== null;
    const hasAnyOf = field.anyOf !== undefined && field.anyOf !== null;
    const hasItems = field.items !== undefined && field.items !== null;
    const hasArrayBounds = limits.minItems !== undefined || limits.maxItems !== undefined;
    if (field.type === "boolean") {
      if (hasEnum || hasOneOf || hasAnyOf || hasItems || hasArrayBounds) return null;
      fields.push({ name, kind: "boolean", choices: ["true", "false"], ...limitsOf, ask: options(["true", "false"]) });
    } else if (field.type === "number" || field.type === "integer") {
      if (hasEnum || hasOneOf || hasAnyOf || hasItems || hasArrayBounds) return null;
      fields.push({ name, kind: field.type, ...limitsOf, ask: { ...base, options: [] } });
    } else if (field.type === "string") {
      if (hasItems || hasArrayBounds || Number(hasEnum) + Number(hasOneOf) + Number(hasAnyOf) > 1) return null;
      if (hasEnum) {
        const choices = plainEnumChoices(field.enum);
        if (!choices) return null;
        fields.push({ name, kind: "string", choices, ...limitsOf, ask: options(choices.map((choice) => choice.trim())) });
      } else if (hasOneOf || hasAnyOf) {
        const titled = titledChoiceOptions(hasOneOf ? field.oneOf : field.anyOf);
        if (!titled) return null;
        fields.push({
          name,
          kind: "string",
          choiceValues: titled.choiceValues,
          ...limitsOf,
          ask: { ...base, options: titled.options, custom: false },
        });
      } else {
        fields.push({ name, kind: "string", ...limitsOf, ask: { ...base, options: [] } });
      }
    } else if (field.type === "array") {
      if (hasEnum || hasOneOf || hasAnyOf) return null;
      const items = arrayItemsOptions(field.items);
      if (!items) return null;
      const minItems = limits.minItems ?? 0;
      const maxItems = limits.maxItems ?? Infinity;
      if (maxItems === 0 || minItems > maxItems || minItems > items.options.length) return null;
      fields.push({
        name,
        kind: "array",
        ...(items.choices ? { choices: items.choices } : {}),
        ...(items.choiceValues ? { choiceValues: items.choiceValues } : {}),
        ...limitsOf,
        ask: { ...base, multiSelect: true, options: items.options, custom: false },
      });
    } else {
      return null;
    }
  }
  // A card reply answers by question text, so two fields sharing one text could not be told apart.
  if (new Set(fields.map((field) => field.ask.question)).size !== fields.length) return null;
  return fields;
}

function plainValue(field: ElicitationField, answer: string): string | number | boolean | string[] | undefined {
  if (field.kind === "boolean") return answer === "true" ? true : answer === "false" ? false : undefined;
  if (field.kind === "string") {
    if (field.choiceValues) return field.choiceValues.get(answer);
    if (!field.choices) return answer;
    // The card hands back a trimmed label; the schema wants its own exact value, and only when one matches.
    const matches = field.choices.filter((choice) => choice.trim() === answer);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (field.kind === "array") {
    const picked = pickedOptionLabels(answer, field.ask);
    if (picked.other) return undefined;
    const selected: string[] = [];
    for (const label of picked.labels) {
      let resolved: string | undefined;
      if (field.choiceValues) {
        resolved = field.choiceValues.get(label);
      } else if (field.choices) {
        const matches = field.choices.filter((choice) => choice.trim() === label);
        resolved = matches.length === 1 ? matches[0] : undefined;
      }
      if (resolved === undefined) return undefined;
      if (!selected.includes(resolved)) selected.push(resolved);
    }
    return selected.length > 0 ? selected : undefined;
  }
  const value = Number(answer);
  if (!Number.isFinite(value)) return undefined;
  return field.kind === "integer" && !Number.isInteger(value) ? undefined : value;
}

export function withinStringLimits(limits: ElicitationLimits | undefined, value: string): boolean {
  if (!limits) return true;
  // JSON Schema counts Unicode code points, not UTF-16 code units.
  const length = [...value].length;
  return (limits.minLength === undefined || length >= limits.minLength) &&
    (limits.maxLength === undefined || length <= limits.maxLength) &&
    (limits.pattern === undefined || new RegExp(limits.pattern).test(value));
}

function withinLimits(field: ElicitationField, value: string | number | boolean | string[]): boolean {
  const limits = field.limits;
  if (!limits) return true;
  if (Array.isArray(value)) {
    return (limits.minItems === undefined || value.length >= limits.minItems) &&
      (limits.maxItems === undefined || value.length <= limits.maxItems);
  }
  if (typeof value === "number") return (limits.minimum === undefined || value >= limits.minimum) && (limits.maximum === undefined || value <= limits.maximum);
  if (typeof value !== "string") return true;
  return withinStringLimits(limits, value);
}

/** The schema's value for one answer; undefined when it does not fit the field's type. */
function valueOf(field: ElicitationField, answer: string): string | number | boolean | string[] | undefined {
  const value = plainValue(field, answer);
  return value === undefined || !withinLimits(field, value) ? undefined : value;
}

/** The `accept` content for a card's answer, or null when a required field is still unanswered or malformed. */
export function elicitationContent(fields: readonly ElicitationField[], message: string | undefined): Record<string, unknown> | null {
  if (!message || message === QUESTION_DISMISS_MESSAGE) return null;
  const answers = questionAnswersByQuestion(message, fields.map((field) => field.ask));
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = answers[field.ask.question];
    if (raw === undefined) {
      if (field.ask.optional) continue;
      return null;
    }
    const value = valueOf(field, raw);
    // An answered field that does not fit its schema declines the form; it is never sent as accepted or dropped.
    if (value === undefined) return null;
    content[field.name] = value;
  }
  return content;
}

type Body<T> = T extends unknown ? Omit<T, "threadId" | "turnId" | "provider" | "providerInstanceId" | "createdAt" | "eventId"> : never;
type CardEvent = Body<Extract<RuntimeEvent, { type: "request.opened" | "request.resolved" }>>;

/** Codex's `mcpServer/elicitation/request` as the same question card; false when its schema stays declined. */
export function openCodexElicitationForm(input: {
  params: any;
  /** The card's own id, distinct from the JSON-RPC frame it answers. */
  cardId: string;
  frameId: unknown;
  asks: Map<string, CodexAsk>;
  send: (frame: unknown) => void;
  emit: (event: CardEvent) => void;
}): boolean {
  const { params, cardId, frameId, asks, send, emit } = input;
  const fields = params?.mode === "url" ? null : elicitationForm(params?.requestedSchema);
  if (!fields) return false;
  const questions = fields.map((field) => field.ask);
  const server = typeof params.serverName === "string" ? params.serverName.trim() : "";
  const message = typeof params.message === "string" ? params.message.trim() : "";
  // No timer: like the person's own question, the card waits for them; the server may give up on its own.
  asks.set(cardId, async (behavior, reply, source = "user"): Promise<RequestOutcome> => {
    if (!asks.delete(cardId)) return "unavailable";
    const content = behavior === "answer" && source === "user" ? elicitationContent(fields, reply) : null;
    send({ jsonrpc: "2.0", id: frameId, result: content ? { action: "accept", content } : { action: "decline" } });
    emit({ type: "request.resolved", requestId: cardId, behavior: content ? "answer" : "deny", source });
    return content ? "answered" : "rejected";
  });
  emit({
    type: "request.opened",
    requestId: cardId,
    requestType: "question",
    tool: server ? `mcp__${server}` : "mcp",
    summary: message ? `${server ? `${server}: ` : ""}${message}` : questions[0]!.question,
    questions,
    declinable: true,
    requiresExplicitApproval: true,
  });
  return true;
}
