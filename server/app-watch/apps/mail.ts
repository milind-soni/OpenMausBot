import { GMAIL_APP, GMAIL_NEW_MESSAGE } from "../../../shared/app-triggers.ts";
import { addressIn, GMAIL_FETCH_TOOL, GMAIL_MESSAGE_TOOL, GMAIL_PROFILE_TOOL, GMAIL_THREAD_TOOL, OUTLOOK_LIST_TOOL, OUTLOOK_MESSAGE_TOOL, type EmailHeader, type ThreadMail } from "../../connected-reads.ts";
import { bodyText } from "../../email-code.ts";
import { automatedSender } from "../../host/check-plan.ts";
import { clip } from "../../host/text-clip.ts";
import { mailIds } from "../sent-mail.ts";
import type { AppReads, Happening, Round, WatchedApp } from "../types.ts";

/** The subject Exchange and Outlook put on an automatic answer: English, German, French, Spanish, Portuguese and Italian
 *  only. Read only without headers, and kept narrow: a person's mail must never be taken for one. */
const AUTO_SUBJECT = /^(?:automatic reply|automatische antwort|réponse automatique|respuesta automática|resposta automática|risposta automatica)\s*:/i;
/** A bounce is automatic too, and must be told. */
const BOUNCE_SENDER = /^(?:mailer-daemon|postmaster)@/;
const PREFIXES = /^(?:(?:re|fwd|fw|aw|wg|sv|tr|rv)\s*:\s*)+/i;
const PREVIEW_MAX = 300;
const FOLDER_MAX = 100;
const FOLDER_PAGES = 5;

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

const listed = (email: EmailHeader, app: string, accountId: string): Happening => ({
  eventId: `check:${email.id}`, app, accountId, itemId: email.id, subjectId: email.threadId, from: email.from, title: email.subject, preview: email.preview, at: email.at,
});

const answersItself = ({ automatic, title }: Happening) => automatic ?? AUTO_SUBJECT.test(title);

function outlookSince(reads: AppReads, folder: "inbox" | "sentitems", accountId: string, { since, lists }: Round): Promise<{ emails: EmailHeader[]; more: boolean }> {
  const key = JSON.stringify([accountId, folder]);
  const list = lists.get(key) ?? outlookPages(reads, folder, since);
  lists.set(key, list);
  return list;
}

async function outlookPages(reads: AppReads, folder: "inbox" | "sentitems", since: number): Promise<{ emails: EmailHeader[]; more: boolean }> {
  const found = new Map<string, EmailHeader>();
  let more = true;
  for (let page = 0, until: number | undefined; more && page < FOLDER_PAGES; page += 1) {
    const read = await reads.outlookFolder(folder, since, FOLDER_MAX, until);
    for (const email of read.emails) found.set(email.id, email);
    more = read.more;
    if (!read.emails.length) break;
    until = Math.min(...read.emails.map((email) => email.at));
  }
  return { emails: [...found.values()], more };
}

/** Gmail and Outlook. The event's field names follow Composio's documentation and are not yet checked live. */
export const mail: WatchedApp = {
  apps: ["gmail", "outlook"],
  tools: (app) => (app === GMAIL_APP ? [GMAIL_FETCH_TOOL, GMAIL_MESSAGE_TOOL, GMAIL_PROFILE_TOOL, GMAIL_THREAD_TOOL] : [OUTLOOK_LIST_TOOL, OUTLOOK_MESSAGE_TOOL]),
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
    if (!BOUNCE_SENDER.test(from) && answersItself(happening)) return true;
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
  name: (app) => (app === GMAIL_APP ? "Gmail" : "Outlook"),
  who: (from) => from.replace(/<[^<>]*>\s*$/, "").replace(/^["\s]+|["\s]+$/g, "") || addressIn(from),
  line: (answered, titled) => (answered
    ? titled ? "watch.card.emailAnsweredTitled" : "watch.card.emailAnswered"
    : titled ? "watch.card.emailNewTitled" : "watch.card.emailNew"),
  // Outlook's own address is not read: its sent folder tells what the person wrote.
  own: async (reads, app) => (app === GMAIL_APP ? [await reads.address()] : []),
  async read(reads, { app, itemId }) {
    const whole = await (app === GMAIL_APP ? reads.gmailMail(itemId) : reads.outlookMail(itemId));
    return whole && { body: bodyText(whole.body), ...(whole.headers.length ? mailFacts(whole.headers) : {}) };
  },
  async conversation(reads, { app, accountId, subjectId }, since, own, round = { since, lists: new Map() }) {
    const said = (email: EmailHeader, mine: boolean, headers: readonly unknown[] = []) => ({ happening: { ...listed(email, app, accountId), subjectId, ...(headers.length ? mailFacts(headers) : {}) }, mine });
    if (app !== GMAIL_APP) {
      const [inbox, sent] = await Promise.all([outlookSince(reads, "inbox", accountId, round), outlookSince(reads, "sentitems", accountId, round)]);
      const missing = ({ emails, more }: typeof inbox) => more && !emails.some((email) => email.at < since);
      const here = (emails: EmailHeader[], mine: boolean) => emails.filter((email) => email.threadId === subjectId).map((email) => said(email, mine)).filter((one) => !(mine && answersItself(one.happening)));
      return { said: [...here(inbox.emails, false), ...here(sent.emails, true)], whole: !missing(inbox) && !missing(sent) };
    }
    const { messages, whole } = await reads.gmailThread(subjectId, since);
    const isMine = (message: ThreadMail) => message.sent === true || own.includes(addressIn(message.from));
    const all = await Promise.all(messages.filter((message) => !message.draft).map(async (message) => {
      const mine = isMine(message);
      return said(message, mine, message.headers ?? (mine && message.at > since ? (await reads.gmailMail(message.id))?.headers : undefined));
    }));
    return { said: all.filter(({ happening, mine }) => !(mine && answersItself(happening))), whole };
  },
  async since(reads, app, accountId, since, limit, until) {
    const { emails, more } = await (app === GMAIL_APP ? reads.emails(since, limit, until) : reads.outlookFolder("inbox", since, limit, until));
    return { happenings: emails.map((email) => listed(email, app, accountId)), more };
  },
};
