// MCP elicitation through the SDK's `onElicitation`. When an MCP server asks the person something during a tool call,
// the SDK calls it and waits for the answer; its signal aborts when the CLI withdraws the question (the server gave up).
// A plain confirmation becomes an approval card; a flat form (string, number, integer, boolean and enum fields, as the
// MCP spec allows) becomes a question card; a link or a schema outside that spec is declined at once with a note.
import type { ElicitationRequest, ElicitationResult } from "@anthropic-ai/claude-agent-sdk";

import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { noticeFailure, noticeSummary } from "../chat-notices.ts";
import type { DRIVER_NOTICE } from "./driver-notices.ts";
import { elicitationContent, elicitationForm, type ElicitationField } from "./mcp-elicitation-form.ts";

type Body<T> = T extends unknown ? Omit<T, "threadId" | "turnId" | "provider" | "providerInstanceId" | "createdAt" | "eventId"> : never;
type ElicitationEvent = Body<Extract<RuntimeEvent, { type: "request.opened" | "request.resolved" | "runtime.notice" }>>;
type Behavior = "allow" | "deny" | "answer";

const CARD_PREFIX = "elicitation:";
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** `alive` false: the CLI that asked is gone, so a question it withdraws is withdrawn by the system, not timed out. */
export function claudeElicitations(
  emit: (event: ElicitationEvent) => void,
  alive: () => boolean = () => true,
  isActive?: () => boolean,
) {
  // A confirmation stores null fields; a form keeps the fields its answer is read back into.
  const pending = new Map<string, { fields: ElicitationField[] | null; settle: (result: ElicitationResult) => void }>();
  let sent = 0;
  const resolved = (id: string, behavior: Behavior, source: "user" | "timeout" | "system") =>
    emit({ type: "request.resolved", requestId: CARD_PREFIX + id, behavior, source });
  return {
    /** The SDK's `onElicitation`: settles with the person's answer, a decline, or a decline once `signal` withdraws it. */
    ask(r: ElicitationRequest, options: { signal: AbortSignal; requestId?: string }): Promise<ElicitationResult> {
      const id = options.requestId ?? `e${++sent}`;
      const serverName = text(r.serverName);
      const server = text(r.displayName) || serverName;
      const message = text(r.message);
      const schema = r.requestedSchema as { properties?: unknown; required?: unknown } | undefined;
      const properties = schema?.properties;
      const required = schema?.required;
      // A required name with no declared property still needs a value the card can't collect.
      const fields = new Set([
        ...(properties && typeof properties === "object" ? Object.keys(properties) : []),
        ...(Array.isArray(required) ? required.filter((name: unknown) => typeof name === "string") : []),
      ]).size;
      const form = r.mode === "url" ? null : elicitationForm(r.requestedSchema);
      if (r.mode === "url" || (fields > 0 && !form)) {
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
        return Promise.resolve({ action: "decline" });
      }
      if (options.signal.aborted || (isActive && !isActive())) return Promise.resolve({ action: "decline" });
      const summary = message
        ? server ? { summary: `${server}: ${message}` } : noticeSummary("chat.notice.elicitationMessageGeneric", { message })
        : server ? noticeSummary("chat.notice.elicitationContinue", { server }) : noticeSummary("chat.notice.elicitationContinueGeneric");
      return new Promise((resolve) => {
        const withdrawn = () => {
          if (!pending.delete(id)) return;
          resolved(id, "deny", alive() ? "timeout" : "system");
          resolve({ action: "decline" });
        };
        options.signal.addEventListener("abort", withdrawn, { once: true });
        pending.set(id, { fields: form, settle: (result) => { options.signal.removeEventListener("abort", withdrawn); resolve(result); } });
        emit(form
          ? {
              type: "request.opened",
              requestId: CARD_PREFIX + id,
              requestType: "question",
              tool: serverName ? `mcp__${serverName}` : "mcp",
              ...summary,
              questions: form.map((field) => field.ask),
              declinable: true,
              requiresExplicitApproval: true,
            }
          : {
              type: "request.opened",
              requestId: CARD_PREFIX + id,
              requestType: "permission",
              tool: serverName ? `mcp__${serverName}` : "mcp",
              ...summary,
              // The server asks, not a tool: Auto mode and remembered tool grants never answer it.
              requiresExplicitApproval: true,
            });
      });
    },
    /**
     * The person's answer to one of these cards: "sent" once the SDK has it, "declined" when a form answer did not fit
     * its schema and the server was told no instead, false when the card is not an open elicitation.
     */
    answer(requestId: string, behavior: Behavior, message?: string): "sent" | "declined" | false {
      if (isActive && !isActive()) return false;
      const id = requestId.startsWith(CARD_PREFIX) ? requestId.slice(CARD_PREFIX.length) : "";
      const open = pending.get(id);
      if (!open) return false;
      pending.delete(id);
      const content = behavior === "answer" && open.fields ? elicitationContent(open.fields, message) : null;
      const accepted = behavior === "allow" || content !== null;
      open.settle(accepted ? { action: "accept", content: (content ?? {}) as ElicitationResult["content"] } : { action: "decline" });
      if (behavior === "answer" && content === null) {
        resolved(id, "deny", "user");
        return "declined";
      }
      resolved(id, behavior, "user");
      return "sent";
    },
    /** The CLI that asked is gone: every open card is withdrawn. */
    close(): void {
      const entries = Array.from(pending.entries());
      pending.clear();
      for (const [id, open] of entries) {
        resolved(id, "deny", "system");
        open.settle({ action: "decline" });
      }
    },
  };
}
