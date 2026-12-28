import { GMAIL_APP, GMAIL_NEW_MESSAGE } from "../../../shared/app-triggers.ts";
import { addressIn } from "../../connected-reads.ts";
import { automatedSender } from "../../host/check-plan.ts";
import { mailIds } from "../sent-mail.ts";
import type { WatchedApp } from "../types.ts";

/** How an automatic answer's subject starts: English, German, French, Spanish, Portuguese and Italian only. */
const AUTO_ANSWER = /^(?:(?:re|aw|sv)\s*:\s*)*(?:automatic (?:reply|response)|auto[- ]?reply|out of (?:the )?office(?: auto[- ]?reply| reply)?|abwesenheitsnotiz|automatische antwort|réponse automatique|respuesta automática|resposta automática|risposta automatica)\s*(?::|$)/i;
const PREFIXES = /^(?:(?:re|fwd|fw|aw|wg|sv|tr|rv)\s*:\s*)+/i;
const PREVIEW_MAX = 300;

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const flat = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const subjectKey = (title: string) => flat(title).replace(PREFIXES, "").toLowerCase();

/** Mail a list or a machine sent, going by its headers. */
function bulk(data: Record<string, unknown>): boolean {
  const headers = record(data.payload)?.headers;
  return (Array.isArray(headers) ? headers : []).map(record).some((header) => {
    const name = flat(header?.name).toLowerCase();
    const value = flat(header?.value).toLowerCase();
    return name === "list-unsubscribe" || name === "list-id"
      || (name === "precedence" && /^(?:bulk|list|junk)$/.test(value))
      || (name === "auto-submitted" && value !== "no");
  });
}

/** Gmail and Outlook. The event's field names follow Composio's documentation and are not yet checked live. */
export const mail: WatchedApp = {
  apps: ["gmail", "outlook"],
  // The config of an ordinary "new email" automation with no filter, so the two share one trigger.
  events: (app) => (app === GMAIL_APP ? [{ event: GMAIL_NEW_MESSAGE, config: {} }] : []),
  happening(event, app, accountId) {
    const { data } = event;
    const { conversationId, messageId } = mailIds(data);
    if (!messageId) return null;
    const preview = record(data.preview);
    const sentAt = Date.parse(flat(data.message_timestamp ?? data.messageTimestamp));
    return {
      eventId: event.id, app, accountId,
      itemId: messageId,
      subjectId: conversationId ?? messageId,
      from: flat(data.sender ?? data.from),
      title: flat(data.subject ?? preview?.subject),
      preview: flat(preview?.body ?? data.snippet ?? data.message_text).slice(0, PREVIEW_MAX),
      at: Number.isFinite(sentAt) ? sentAt : event.receivedAt,
      bulk: bulk(data),
    };
  },
  neverNews(happening, own, followed) {
    const from = addressIn(happening.from);
    if (from && own.some((one) => one.toLowerCase() === from)) return true;
    if (AUTO_ANSWER.test(happening.title)) return true;
    // A list or no-reply sender in a followed conversation can be the answer, or the bounce.
    return !followed && (happening.bulk || automatedSender(happening.from));
  },
  answers: (happening, followed) =>
    followed.to.includes(addressIn(happening.from)) && subjectKey(followed.title) === subjectKey(happening.title),
  matters: {
    now: "Needs an answer, a deadline, money, an answer to an email a bot sent",
    roundup: "Worth knowing, no hurry",
    never: "Newsletters, receipts, automatic answers",
  },
  words: ["email", "e-mail", "mail", "inbox", "gmail", "outlook"],
};
