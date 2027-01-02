// ACP elicitation (`elicitation/create` and legacy `session/elicitation` / `_session/elicitation`) routed into
// OpenMausBot's existing question/confirmation cards.
// Protocol method routing and legacy nested-action response mapping adapted from pingdotgg/t3code@6764796ffcc
// packages/effect-acp/src/client.ts:992-1042, MIT License, Copyright (c) 2026 T3 Tools Inc.
// (full text in third_party/t3-code/LICENSE); modified: plain TypeScript wired into OpenMausBot RuntimeEvent.
import { askQuestionSummary, questionChoices, type AskQuestion } from "../../../shared/ask-question.ts";
import { newId, type RuntimeEvent } from "../../contracts.ts";
import { noticeFailure, noticeSummary } from "../../chat-notices.ts";
import type { DRIVER_NOTICE } from "../driver-notices.ts";
import { elicitationContent, elicitationForm } from "../mcp-elicitation-form.ts";
import type { AcpAskFinish } from "./turn-state.ts";

export const ACP_ELICITATION_CREATE = "elicitation/create";
const LEGACY_ELICITATION_METHODS = new Set(["session/elicitation", "_session/elicitation"]);

export type AcpElicitationResponse =
  | { action: "accept"; content?: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

/** A parsed elicitation form ready to render in QuestionCard and map answers back into schema content. */
export interface AcpElicitationFormResult {
  questions: AskQuestion[];
  answered(message: string): Record<string, unknown> | null;
  tool?: string;
  summary?: string;
}

/** Per-driver elicitation configuration plugged into AcpSupport. */
export interface AcpElicitationSupport {
  /** Driver-specific form extractor (e.g. Antigravity's qN/qN_other schema); returns null to fall back to generic MCP forms. */
  parseForm?(params: Record<string, unknown>): AcpElicitationFormResult | null;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function isAcpElicitationMethod(method: unknown): method is string {
  return typeof method === "string" && (method === ACP_ELICITATION_CREATE || LEGACY_ELICITATION_METHODS.has(method));
}

/** Advertises only `elicitation.form` (never `url`: OpenMausBot always declines URL elicitations). */
export function acpElicitationCapability(
  elicitation: boolean | AcpElicitationSupport | undefined,
): { elicitation: { form: Record<string, never> } } | Record<string, never> {
  return elicitation ? { elicitation: { form: {} } } : {};
}

/** Live `elicitation/create` takes a flat response; legacy `session/elicitation` wraps it under `action`. */
export function elicitationWireResult(method: string, response: AcpElicitationResponse): unknown {
  return method === ACP_ELICITATION_CREATE ? response : { action: response };
}

/** Between turns or on unrouted links, an enabled elicitation request is cancelled rather than left hanging. */
export function refuseAcpElicitation(
  msg: { id?: unknown; method?: unknown },
  elicitation: boolean | AcpElicitationSupport | undefined,
  send: (obj: unknown) => void,
): boolean {
  if (!elicitation || !isAcpElicitationMethod(msg.method)) return false;
  send({ jsonrpc: "2.0", id: msg.id, result: elicitationWireResult(msg.method, { action: "cancel" }) });
  return true;
}

function declaredFieldCount(requestedSchema: unknown): number {
  const schema = plainRecord(requestedSchema);
  const properties = plainRecord(schema?.properties);
  const required = Array.isArray(schema?.required)
    ? schema.required.filter((name: unknown): name is string => typeof name === "string")
    : [];
  return new Set([...(properties ? Object.keys(properties) : []), ...required]).size;
}

const ROOT_OBJECT_KEYS = new Set([
  "$schema",
  "$id",
  "id",
  "$comment",
  "$defs",
  "definitions",
  "type",
  "title",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "default",
  "examples",
  "deprecated",
  "readOnly",
]);

interface RootObjectConstraints {
  propertyCount: number;
  minProperties: number;
  maxProperties: number;
}

function parseRootObjectConstraints(requestedSchema: unknown): RootObjectConstraints | null {
  const schema = plainRecord(requestedSchema);
  if (!schema) return null;
  if (!Object.keys(schema).every((key) => ROOT_OBJECT_KEYS.has(key))) return null;
  if (schema.type !== undefined && schema.type !== "object") return null;
  const properties = plainRecord(schema.properties);
  if (!properties) return null;
  const propertyCount = Object.keys(properties).length;
  const required = new Set<string>();
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return null;
    for (const name of schema.required) {
      if (typeof name !== "string" || !Object.hasOwn(properties, name)) return null;
      required.add(name);
    }
  }
  let minProperties = 0;
  if (schema.minProperties !== undefined) {
    if (typeof schema.minProperties !== "number" || !Number.isInteger(schema.minProperties) || schema.minProperties < 0) {
      return null;
    }
    minProperties = schema.minProperties;
  }
  let maxProperties = Infinity;
  if (schema.maxProperties !== undefined) {
    if (typeof schema.maxProperties !== "number" || !Number.isInteger(schema.maxProperties) || schema.maxProperties < 0) {
      return null;
    }
    maxProperties = schema.maxProperties;
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean" &&
    !plainRecord(schema.additionalProperties)
  ) {
    return null;
  }
  if (minProperties > maxProperties || minProperties > propertyCount || required.size > maxProperties) {
    return null;
  }
  if (propertyCount > 0 && maxProperties === 0) return null;
  return { propertyCount, minProperties, maxProperties };
}

function withinRootPropertyBounds(content: Record<string, unknown>, bounds: RootObjectConstraints): boolean {
  const count = Object.keys(content).length;
  return count >= bounds.minProperties && count <= bounds.maxProperties;
}

function declineWithNotice(
  msg: { id?: unknown },
  method: string,
  params: Record<string, unknown> | null,
  displayName: string,
  send: (obj: unknown) => void,
  emit: (event: RuntimeEvent) => void,
  base: () => Pick<RuntimeEvent, "eventId" | "provider" | "threadId" | "turnId" | "createdAt">,
): void {
  const serverName = text(params?.serverName);
  const server = text(params?.displayName) || serverName || displayName;
  const message = text(params?.message);
  const isUrl = params?.mode === "url";
  const url = text(params?.url);
  const withUrl = /^https:\/\//i.test(url);
  const fields = declaredFieldCount(params?.requestedSchema);
  const key: keyof typeof DRIVER_NOTICE = isUrl
    ? `chat.notice.elicitationUrlDeclined${server ? "" : "Generic"}${withUrl ? "WithUrl" : ""}`
    : `chat.notice.elicitationFormDeclined${server ? "" : "Generic"}${fields <= 1 ? "One" : "Many"}${message ? "Message" : ""}`;
  emit({
    ...base(),
    type: "runtime.notice",
    ...noticeFailure(key, {
      ...(server ? { server } : {}),
      ...(isUrl
        ? (withUrl ? { url } : {})
        : { ...(fields <= 1 ? {} : { fields }), ...(message ? { message } : {}) }),
    }),
  });
  send({ jsonrpc: "2.0", id: msg.id, result: elicitationWireResult(method, { action: "decline" }) });
}

/**
 * Handles an inbound ACP elicitation request during an active turn.
 * Returns false when the driver has not enabled elicitation or the method is not an elicitation request.
 */
export function openAcpElicitation(
  msg: { id?: unknown; method?: unknown; params?: unknown },
  support: { elicitation?: boolean | AcpElicitationSupport; displayName: string },
  turn: { asks: Map<string, AcpAskFinish>; controlsHost: boolean; flushAssistantText: () => void; state?: { stopped: boolean; settled: boolean }; revoked?: () => boolean },
  send: (message: unknown) => void,
  emit: (event: RuntimeEvent) => void,
  base: () => Pick<RuntimeEvent, "eventId" | "provider" | "threadId" | "turnId" | "createdAt">,
): boolean {
  if (!support.elicitation || !isAcpElicitationMethod(msg.method)) return false;
  const method = msg.method;
  const params = plainRecord(msg.params);
  if (!params || params.mode === "url" || (params.mode !== undefined && params.mode !== "form")) {
    declineWithNotice(msg, method, params, support.displayName, send, emit, base);
    return true;
  }

  const rootConstraints = parseRootObjectConstraints(params.requestedSchema);
  if (!rootConstraints) {
    declineWithNotice(msg, method, params, support.displayName, send, emit, base);
    return true;
  }

  const serverName = text(params.serverName);
  const server = text(params.displayName) || serverName;
  const message = text(params.message);
  const isRevoked = () => Boolean(turn.revoked?.() || turn.state?.stopped || turn.state?.settled);

  if (rootConstraints.propertyCount === 0) {
    turn.flushAssistantText();
    if (isRevoked()) {
      send({ jsonrpc: "2.0", id: msg.id, result: elicitationWireResult(method, { action: "cancel" }) });
      return true;
    }
    const requestId = newId();
    const finish: AcpAskFinish = (behavior, source = "user") => {
      if (source === "user" && isRevoked()) return "unavailable";
      if (!turn.asks.delete(requestId)) return "unavailable";
      if (behavior === "cancel" || source !== "user") {
        send({ jsonrpc: "2.0", id: msg.id, result: elicitationWireResult(method, { action: "cancel" }) });
        emit({ ...base(), type: "request.resolved", requestId, behavior: "deny", source });
        return "rejected";
      }
      const accepted = behavior === "allow";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: elicitationWireResult(method, accepted ? { action: "accept", content: {} } : { action: "decline" }),
      });
      emit({ ...base(), type: "request.resolved", requestId, behavior: accepted ? "allow" : "deny", source });
      return accepted ? "allowed-once" : "rejected";
    };
    turn.asks.set(requestId, finish);
    const summary = message
      ? (server ? { summary: `${server}: ${message}` } : noticeSummary("chat.notice.elicitationMessageGeneric", { message }))
      : (server ? noticeSummary("chat.notice.elicitationContinue", { server }) : noticeSummary("chat.notice.elicitationContinueGeneric"));
    emit({
      ...base(),
      type: "request.opened",
      requestId,
      requestType: "permission",
      tool: serverName ? `mcp__${serverName}` : "mcp",
      ...summary,
      requiresExplicitApproval: true,
      approvalScope: turn.controlsHost ? "local-computer" : undefined,
    });
    return true;
  }

  let parsed: AcpElicitationFormResult | null =
    typeof support.elicitation === "object" ? (support.elicitation.parseForm?.(params) ?? null) : null;
  if (!parsed) {
    const fields = elicitationForm(params.requestedSchema);
    if (fields) {
      const questions = fields.map((field) => field.ask);
      parsed = {
        questions,
        answered: (reply) => elicitationContent(fields, reply),
        tool: serverName ? `mcp__${serverName}` : "mcp",
        summary: message ? (server ? `${server}: ${message}` : message) : askQuestionSummary(questions),
      };
    }
  }

  if (!parsed) {
    declineWithNotice(msg, method, params, support.displayName, send, emit, base);
    return true;
  }

  turn.flushAssistantText();
  if (isRevoked()) {
    send({ jsonrpc: "2.0", id: msg.id, result: elicitationWireResult(method, { action: "cancel" }) });
    return true;
  }
  const requestId = newId();
  const finish: AcpAskFinish = (behavior, source = "user", reply) => {
    if (source === "user" && isRevoked()) return "unavailable";
    if (!turn.asks.delete(requestId)) return "unavailable";
    if (behavior === "cancel" || source !== "user") {
      send({ jsonrpc: "2.0", id: msg.id, result: elicitationWireResult(method, { action: "cancel" }) });
      emit({ ...base(), type: "request.resolved", requestId, behavior: "deny", source });
      return "rejected";
    }
    const rawContent = behavior === "answer" && typeof reply === "string" && reply.trim()
      ? parsed.answered(reply)
      : null;
    const content = rawContent && withinRootPropertyBounds(rawContent, rootConstraints) ? rawContent : null;
    const accepted = content !== null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: elicitationWireResult(method, accepted ? { action: "accept", content } : { action: "decline" }),
    });
    emit({ ...base(), type: "request.resolved", requestId, behavior: accepted ? "answer" : "deny", source });
    return accepted ? "answered" : "rejected";
  };
  turn.asks.set(requestId, finish);
  const choices = questionChoices(parsed.questions);
  emit({
    ...base(),
    type: "request.opened",
    requestId,
    requestType: "question",
    tool: parsed.tool ?? (serverName ? `mcp__${serverName}` : "mcp"),
    summary: parsed.summary ?? askQuestionSummary(parsed.questions),
    questions: parsed.questions,
    ...(choices ? { choices } : {}),
    declinable: true,
    requiresExplicitApproval: true,
    approvalScope: turn.controlsHost ? "local-computer" : undefined,
  });
  return true;
}
