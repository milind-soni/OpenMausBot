import { GMAIL_APP, GMAIL_NEW_MESSAGE } from "../../../shared/app-triggers.ts";
import { addressIn } from "../../connected-reads.ts";
import { automatedSender } from "../../host/check-plan.ts";
import { clip } from "../../host/text-clip.ts";
import { mailIds } from "../sent-mail.ts";
import type { WatchedApp } from "../types.ts";

/** The subject Exchange and Outlook put on an automatic answer: English, German, French, Spanish, Portuguese and Italian
 *  only. Read only without headers, and kept narrow: a person's mail must never be taken for one. */
const AUTO_SUBJECT = /^(?:automatic reply|automatische antwort|réponse automatique|respuesta automática|resposta automática|risposta automatica)\s*:/i;
/** A bounce is automatic too, and must be told. */
const BOUNCE_SENDER = /^(?:mailer-daemon|postmaster)@/;
const PREFIXES = /^(?:(?:re|fwd|fw|aw|wg|sv|tr|rv)\s*:\s*)+/i;
const PREVIEW_MAX = 300;

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const flat = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const subjectKey = (title: string) => flat(title).replace(PREFIXES, "").toLowerCase();

/** What a message's headers say about it. */
export function mailFacts(headers: readonly unknown[]): { bulk: boolean; automatic: boolean } {
  const named = headers.map(record).map((header) => [flat(header?.name).toLowerCase(), flat(header?.value).toLowerCase()] as const);
  const has = (wanted: string, value: (text: string) => boolean = () => true) => named.some(([name, text]) => name === wanted && value(text));
  return {
    // A list one can post to by mail is a discussion or a shared inbox, where people write.
    bulk: !has("list-post", (text) => text.includes("mailto:"))
      && (has("list-unsubscribe") || has("list-id") || has("precedence", (text) => /^(?:bulk|list|junk)$/.test(text))),
    automatic: has("auto-submitted", (text) => text.startsWith("auto-replied")) || has("x-autoreply", (text) => text !== "no"),
  };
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
    const headers = record(data.payload)?.headers;
    const sentAt = Date.parse(flat(data.message_timestamp ?? data.messageTimestamp));
    return {
      eventId: event.id, app, accountId,
      itemId: messageId,
      subjectId: conversationId ?? messageId,
      from: flat(data.sender ?? data.from),
      title: flat(data.subject ?? preview?.subject),
      preview: clip(flat(preview?.body ?? data.snippet ?? data.message_text), PREVIEW_MAX),
      at: Number.isFinite(sentAt) ? sentAt : event.receivedAt,
      ...(Array.isArray(headers) && headers.length ? mailFacts(headers) : {}),
    };
  },
  neverNews(happening, own, followed) {
    const from = addressIn(happening.from);
    if (from && own.some((one) => one.toLowerCase() === from)) return true;
    if (!BOUNCE_SENDER.test(from) && (happening.automatic ?? AUTO_SUBJECT.test(happening.title))) return true;
    // A list or no-reply sender in a followed conversation can be the answer, or the bounce.
    return !followed && (happening.bulk === true || automatedSender(happening.from));
  },
  answers: (happening, followed) => {
    const subject = subjectKey(happening.title);
    return subject !== "" && subject === subjectKey(followed.title) && followed.to.includes(addressIn(happening.from));
  },
  matters: {
    now: "Needs an answer, a deadline, money, an answer to an email a bot sent",
    roundup: "Worth knowing, no hurry",
    never: "Newsletters, receipts, automatic answers",
  },
  words: ["email", "e-mail", "mail", "inbox", "gmail", "outlook"],
};
