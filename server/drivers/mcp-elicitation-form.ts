// A flat MCP elicitation schema (the spec's string, number, integer, boolean and enum fields) as the fields a
// question card collects, and a card's answer read back into the schema's own types.
import { MAX_QUESTIONS, QUESTION_DISMISS_MESSAGE, questionAnswersByQuestion, type AskQuestion } from "../../shared/ask-question.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { RequestOutcome } from "../contracts.ts";
import type { CodexAsk } from "./codex-questions.ts";

/** Anything that names a credential stays declined: an elicitation is not a field to type a secret into. */
const SECRET_FIELD = /token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key|access[-_]?key/i;
const UNSAFE_FIELD = new Set(["__proto__", "constructor", "prototype"]);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** One schema field and the question that collects it. */
export interface ElicitationField {
  name: string;
  kind: "string" | "number" | "integer" | "boolean";
  /** The values a string field accepts, when it is an enum. */
  choices?: readonly string[];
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
}

/** A pattern the card may run synchronously: flat atoms, at most one unbounded quantifier, no nesting or alternation. */
function safePattern(pattern: string): boolean {
  if (pattern.length > 200 || /[()|]/.test(pattern) || /\\[1-9]/.test(pattern)) return false;
  const unbounded = pattern.match(/(?<!\\)[*+]|\{\d+,\}/g)?.length ?? 0;
  return unbounded <= 1;
}

/** A constraint the schema states but a card cannot enforce is not guessed around: the form is declined. */
function fieldLimits(field: Record<string, unknown>): ElicitationLimits | null {
  const limits: ElicitationLimits = {};
  for (const key of ["minimum", "maximum"] as const) {
    const raw = field[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    limits[key] = raw;
  }
  for (const key of ["minLength", "maxLength"] as const) {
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

/**
 * The flat schema as questions, or null when it is outside what a card can collect: nested shapes, types the spec
 * does not allow, a credential, too many fields, a required name with no property, two fields the card cannot tell
 * apart, or a constraint the card cannot enforce.
 */
export function elicitationForm(schema: unknown): ElicitationField[] | null {
  const requested = schema && typeof schema === "object" && !Array.isArray(schema) ? schema as Record<string, unknown> : null;
  const properties = requested?.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return null;
  const entries = Object.entries(properties as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_QUESTIONS) return null;
  const required: string[] = Array.isArray(requested.required)
    ? requested.required.filter((name: unknown): name is string => typeof name === "string")
    : [];
  if (required.some((name) => !Object.hasOwn(properties, name))) return null;
  const fields: ElicitationField[] = [];
  for (const [name, raw] of entries) {
    if (!name.trim() || UNSAFE_FIELD.has(name) || SECRET_FIELD.test(name)) return null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const field = raw as Record<string, unknown>;
    // Nested shapes are outside the spec: keep declining them rather than guess a widget.
    if (field.oneOf || field.anyOf || field.allOf || field.$ref || field.properties || field.items) return null;
    // JSON Schema marks secrets two ways the name alone does not always show.
    if (field.writeOnly === true || SECRET_FIELD.test(text(field.format))) return null;
    const limits = fieldLimits(field);
    if (!limits) return null;
    const description = text(field.description);
    const header = text(field.title).slice(0, 120);
    const base = {
      question: description ? `${name}: ${description}` : name,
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
    if (field.type === "boolean") {
      fields.push({ name, kind: "boolean", choices: ["true", "false"], ...limitsOf, ask: options(["true", "false"]) });
    } else if (field.type === "number" || field.type === "integer") {
      fields.push({ name, kind: field.type, ...limitsOf, ask: { ...base, options: [] } });
    } else if (field.type === "string" && Array.isArray(field.enum)) {
      const choices = field.enum.filter((value): value is string => typeof value === "string");
      if (!choices.length || choices.length !== field.enum.length) return null;
      // The card hands back a trimmed label, so choices that trim to the same text cannot be told apart.
      if (new Set(choices.map((choice) => choice.trim())).size !== choices.length) return null;
      fields.push({ name, kind: "string", choices, ...limitsOf, ask: options(choices) });
    } else if (field.type === "string") {
      fields.push({ name, kind: "string", ...limitsOf, ask: { ...base, options: [] } });
    } else {
      return null;
    }
  }
  // A card reply answers by question text, so two fields sharing one text could not be told apart.
  if (new Set(fields.map((field) => field.ask.question)).size !== fields.length) return null;
  return fields;
}

function plainValue(field: ElicitationField, answer: string): string | number | boolean | undefined {
  if (field.kind === "boolean") return answer === "true" ? true : answer === "false" ? false : undefined;
  if (field.kind === "string") {
    if (!field.choices) return answer;
    // The card hands back a trimmed label; the schema wants its own exact value, and only when one matches.
    const matches = field.choices.filter((choice) => choice.trim() === answer);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const value = Number(answer);
  if (!Number.isFinite(value)) return undefined;
  return field.kind === "integer" && !Number.isInteger(value) ? undefined : value;
}

function withinLimits(field: ElicitationField, value: string | number | boolean): boolean {
  const limits = field.limits;
  if (!limits) return true;
  if (typeof value === "number") return (limits.minimum === undefined || value >= limits.minimum) && (limits.maximum === undefined || value <= limits.maximum);
  if (typeof value !== "string") return true;
  // JSON Schema counts Unicode code points, not UTF-16 code units.
  const length = [...value].length;
  return (limits.minLength === undefined || length >= limits.minLength) &&
    (limits.maxLength === undefined || length <= limits.maxLength) &&
    (limits.pattern === undefined || new RegExp(limits.pattern).test(value));
}

/** The schema's value for one answer; undefined when it does not fit the field's type. */
function valueOf(field: ElicitationField, answer: string): string | number | boolean | undefined {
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
