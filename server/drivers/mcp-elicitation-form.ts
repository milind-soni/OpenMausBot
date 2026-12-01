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
  ask: AskQuestion;
}

/**
 * The flat schema as questions, or null when it is outside what a card can collect: nested shapes, types the spec
 * does not allow, a credential, too many fields, a required name with no property, or nothing required at all.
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
  // A card sends an answer; a form that requires none has nothing to submit.
  if (!required.length) return null;
  if (required.some((name) => !Object.hasOwn(properties, name))) return null;
  const fields: ElicitationField[] = [];
  for (const [name, raw] of entries) {
    if (UNSAFE_FIELD.has(name) || SECRET_FIELD.test(name)) return null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const field = raw as Record<string, unknown>;
    // Nested shapes are outside the spec: keep declining them rather than guess a widget.
    if (field.oneOf || field.anyOf || field.allOf || field.$ref || field.properties || field.items) return null;
    // JSON Schema marks secrets two ways the name alone does not always show.
    if (field.writeOnly === true || SECRET_FIELD.test(text(field.format))) return null;
    const description = text(field.description);
    const header = text(field.title).slice(0, 120);
    const base = {
      // The name keeps the text unique, so an answer maps back to this one field.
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
    if (field.type === "boolean") {
      fields.push({ name, kind: "boolean", choices: ["true", "false"], ask: options(["true", "false"]) });
    } else if (field.type === "number" || field.type === "integer") {
      fields.push({ name, kind: field.type, ask: { ...base, options: [] } });
    } else if (field.type === "string" && Array.isArray(field.enum)) {
      const choices = field.enum.filter((value): value is string => typeof value === "string");
      if (!choices.length || choices.length !== field.enum.length) return null;
      fields.push({ name, kind: "string", choices, ask: options(choices) });
    } else if (field.type === "string") {
      fields.push({ name, kind: "string", ask: { ...base, options: [] } });
    } else {
      return null;
    }
  }
  return fields;
}

/** The schema's value for one answer; undefined when it does not fit the field's type. */
function valueOf(field: ElicitationField, answer: string): string | number | boolean | undefined {
  if (field.kind === "boolean") return answer === "true" ? true : answer === "false" ? false : undefined;
  if (field.kind === "string") return field.choices && !field.choices.includes(answer) ? undefined : answer;
  const value = Number(answer);
  if (!Number.isFinite(value)) return undefined;
  return field.kind === "integer" && !Number.isInteger(value) ? undefined : value;
}

/** The `accept` content for a card's answer, or null when a required field is still unanswered or malformed. */
export function elicitationContent(fields: readonly ElicitationField[], message: string | undefined): Record<string, unknown> | null {
  if (!message || message === QUESTION_DISMISS_MESSAGE) return null;
  const answers = questionAnswersByQuestion(message, fields.map((field) => field.ask));
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = answers[field.ask.question];
    const value = raw === undefined ? undefined : valueOf(field, raw);
    if (value === undefined) {
      if (field.ask.optional) continue;
      return null;
    }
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
