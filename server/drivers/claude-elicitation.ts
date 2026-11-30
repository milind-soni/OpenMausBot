// MCP elicitation through Claude Code's stream-json control protocol (2.1.317). When an MCP server asks the
// person something during a tool call, the CLI writes {type:"control_request", request:{subtype:"elicitation"}}
// and waits for a control_response on stdin; a control_cancel_request withdraws the question (the server gave up).
// Unanswered, the tool call failed "No response to elicitation prompt within the allowed time". A plain confirmation
// becomes an approval card; a flat form (string, number, integer, boolean and enum fields, as the MCP spec allows)
// becomes a question card; a link or a schema outside that spec is declined at once with a note in the chat.
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { MAX_QUESTIONS, QUESTION_DISMISS_MESSAGE, questionAnswersByQuestion, type AskQuestion } from "../../shared/ask-question.ts";
import { noticeFailure, noticeSummary } from "../chat-notices.ts";
import type { DRIVER_NOTICE } from "./driver-notices.ts";

type Body<T> = T extends unknown ? Omit<T, "threadId" | "turnId" | "provider" | "providerInstanceId" | "createdAt" | "eventId"> : never;
type ElicitationEvent = Body<Extract<RuntimeEvent, { type: "request.opened" | "request.resolved" | "runtime.notice" }>>;
type Behavior = "allow" | "deny" | "answer";

const CARD_PREFIX = "elicitation:";
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
/** Anything that names a credential stays declined: an elicitation is not a field to type a secret into. */
const SECRET_FIELD = /token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key|access[-_]?key/i;
const UNSAFE_FIELD = new Set(["__proto__", "constructor", "prototype"]);

/** One schema field and the question that collects it. */
interface FormField {
  name: string;
  kind: "string" | "number" | "integer" | "boolean";
  /** The values a string field accepts, when it is an enum. */
  choices?: readonly string[];
  ask: AskQuestion;
}

/**
 * The flat schema as questions, or null when it is outside what a card can collect: nested shapes, types the spec
 * does not allow, a credential, too many fields, or a required name with no property.
 */
function formOf(request: any): FormField[] | null {
  const schema = request?.requested_schema;
  const properties = schema && typeof schema === "object" ? schema.properties : undefined;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return null;
  const entries = Object.entries(properties as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_QUESTIONS) return null;
  const required: string[] = Array.isArray(schema.required)
    ? schema.required.filter((name: unknown): name is string => typeof name === "string")
    : [];
  // A card sends an answer; a form that requires none has nothing to submit.
  if (!required.length) return null;
  if (required.some((name) => !Object.hasOwn(properties, name))) return null;
  const fields: FormField[] = [];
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
function valueOf(field: FormField, answer: string): string | number | boolean | undefined {
  if (field.kind === "boolean") return answer === "true" ? true : answer === "false" ? false : undefined;
  if (field.kind === "string") return field.choices && !field.choices.includes(answer) ? undefined : answer;
  const value = Number(answer);
  if (!Number.isFinite(value)) return undefined;
  return field.kind === "integer" && !Number.isInteger(value) ? undefined : value;
}

/** The `accept` content for a card's answer, or null when a required field is still unanswered or malformed. */
function contentOf(fields: readonly FormField[], message: string | undefined): Record<string, unknown> | null {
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

/** `write` settles true once the frame reached the CLI's stdin, false when it could not be sent. */
export function claudeElicitations(write: (frame: unknown) => Promise<boolean>, emit: (event: ElicitationEvent) => void) {
  // A confirmation stores null; a form keeps the fields its answer is read back into.
  const pending = new Map<string, FormField[] | null>();
  // Answers still being written to the CLI; true once the card was withdrawn meanwhile.
  const sending = new Map<string, boolean>();
  const reply = (id: string, response: Record<string, unknown>) =>
    write({ type: "control_response", response: { subtype: "success", request_id: id, response } });
  const resolved = (id: string, behavior: Behavior, source: "user" | "timeout" | "system") =>
    emit({ type: "request.resolved", requestId: CARD_PREFIX + id, behavior, source });
  return {
    /** Consumes an elicitation frame or its withdrawal; false for every other frame. */
    frame(o: any): boolean {
      if (o?.type === "control_cancel_request") {
        if (typeof o.request_id !== "string") return false;
        if (sending.has(o.request_id)) {
          if (!sending.get(o.request_id)) resolved(o.request_id, "deny", "timeout");
          sending.set(o.request_id, true);
          return true;
        }
        if (!pending.delete(o.request_id)) return false;
        resolved(o.request_id, "deny", "timeout");
        return true;
      }
      if (o?.type !== "control_request" || o.request?.subtype !== "elicitation" || typeof o.request_id !== "string") return false;
      const id: string = o.request_id;
      const r = o.request;
      const serverName = text(r.mcp_server_name);
      const server = text(r.display_name) || serverName;
      const message = text(r.message);
      const properties = r.requested_schema?.properties;
      const required = r.requested_schema?.required;
      // A required name with no declared property still needs a value the card can't collect.
      const fields = new Set([
        ...(properties && typeof properties === "object" ? Object.keys(properties) : []),
        ...(Array.isArray(required) ? required.filter((name: unknown) => typeof name === "string") : []),
      ]).size;
      const form = r.mode === "url" ? null : formOf(r);
      if (r.mode === "url" || (fields > 0 && !form)) {
        void reply(id, { action: "decline" });
        const url = text(r.url);
        const withUrl = /^https:\/\//i.test(url);
        const key: keyof typeof DRIVER_NOTICE = r.mode === "url"
          ? `chat.notice.elicitationUrlDeclined${server ? "" : "Generic"}${withUrl ? "WithUrl" : ""}`
          : `chat.notice.elicitationFormDeclined${server ? "" : "Generic"}${fields === 1 ? "One" : "Many"}${message ? "Message" : ""}`;
        emit({
          type: "runtime.notice",
          ...noticeFailure(key, {
            ...(server ? { server } : {}),
            ...(r.mode === "url" ? withUrl ? { url } : {} : {
              ...(fields === 1 ? {} : { fields }),
              ...(message ? { message } : {}),
            }),
          }),
        });
        return true;
      }
      const summary = message
        ? server ? { summary: `${server}: ${message}` } : noticeSummary("chat.notice.elicitationMessageGeneric", { message })
        : server ? noticeSummary("chat.notice.elicitationContinue", { server }) : noticeSummary("chat.notice.elicitationContinueGeneric");
      pending.set(id, form);
      if (form) {
        emit({
          type: "request.opened",
          requestId: CARD_PREFIX + id,
          requestType: "question",
          tool: serverName ? `mcp__${serverName}` : "mcp",
          ...summary,
          questions: form.map((field) => field.ask),
          declinable: true,
          requiresExplicitApproval: true,
        });
        return true;
      }
      emit({
        type: "request.opened",
        requestId: CARD_PREFIX + id,
        requestType: "permission",
        tool: serverName ? `mcp__${serverName}` : "mcp",
        ...summary,
        // The server asks, not a tool: Auto mode and remembered tool grants never answer it.
        requiresExplicitApproval: true,
      });
      return true;
    },
    /**
     * The person's answer to one of these cards: "sent" once the CLI has it, "failed" when it could not be
     * delivered (the card is withdrawn, never shown as approved), "declined" when a form answer did not fit its
     * schema and the CLI was told no instead, false when the card is not an open elicitation.
     */
    async answer(requestId: string, behavior: Behavior, message?: string): Promise<"sent" | "declined" | "failed" | false> {
      const id = requestId.startsWith(CARD_PREFIX) ? requestId.slice(CARD_PREFIX.length) : "";
      if (!pending.has(id)) return false;
      const form = pending.get(id) ?? null;
      pending.delete(id);
      sending.set(id, false);
      const content = behavior === "answer" && form ? contentOf(form, message) : null;
      const accepted = behavior === "allow" || content !== null;
      const delivered = await reply(id, accepted ? { action: "accept", content: content ?? {} } : { action: "decline" });
      const cancelled = sending.get(id);
      sending.delete(id);
      // The card was withdrawn (CLI cancelled, session closed) while the answer was on its way: it never counts.
      if (cancelled) return "failed";
      if (!delivered) {
        resolved(id, "deny", "system");
        return "failed";
      }
      // A form answer that did not fit the schema was sent as a refusal, and says so.
      if (behavior === "answer" && content === null) {
        resolved(id, "deny", "user");
        return "declined";
      }
      resolved(id, behavior, "user");
      return "sent";
    },
    /** The CLI that asked is gone: every open card is withdrawn. */
    close(): void {
      for (const id of pending.keys()) resolved(id, "deny", "system");
      pending.clear();
      // Answers still on their way are withdrawn now too; answer() then reports them as failed.
      for (const [id, withdrawn] of sending) {
        if (withdrawn) continue;
        resolved(id, "deny", "system");
        sending.set(id, true);
      }
    },
  };
}
