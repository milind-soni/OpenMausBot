import { GMAIL_APP, GMAIL_NEW_MESSAGE } from "../../../shared/app-triggers.ts";
import { addressesOf, addressIn, GMAIL_FETCH_TOOL, GMAIL_MESSAGE_TOOL, GMAIL_PROFILE_TOOL, GMAIL_THREAD_TOOL, OUTLOOK_LIST_TOOL, OUTLOOK_MESSAGE_TOOL, type EmailHeader, type ReplyHeaders } from "../../connected-reads.ts";
import { bodyText } from "../../email-code.ts";
import { automatedSender } from "../../host/check-plan.ts";
import { clip } from "../../host/text-clip.ts";
import { mailIds } from "../sent-mail.ts";
import type { AppReads, Happening, People, Round, Sender, WatchedApp } from "../types.ts";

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

/** More people, or longer lines, than a card shows whole. */
const PEOPLE_MAX = 50;
const PEOPLE_CHARS = 1_900;

/** Without a tag ("me+offers@"), and at Gmail without dots and under one name: the same mailbox. */
function mailbox(address: string): string {
  const [name, host] = address.toLowerCase().split("@") as [string, string], plain = name.split("+")[0]!;
  return /^(?:gmail|googlemail)\.com$/.test(host) ? `${plain.replaceAll(".", "")}@gmail.com` : `${plain}@${host}`;
}
const isOneOf = (address: string, list: readonly string[]) => address !== "" && list.some((one) => mailbox(one) === mailbox(address));

/** These people without the person's `own` addresses; null when nobody is left, or more than a card shows whole. */
function peopleOf(to: readonly string[], cc: readonly string[], own: readonly string[]): People | null {
  const theirs = (list: readonly string[], but: readonly string[] = []) => [...new Set(list)].filter((one) => !isOneOf(one, own) && !but.includes(one));
  const people = theirs(to), copied = theirs(cc, people);
  if (!people.length || people.length + copied.length > PEOPLE_MAX || [people, copied].some((list) => list.join(", ").length > PEOPLE_CHARS)) return null;
  return { to: people, cc: copied };
}

/** Security invariant: who an answer goes to comes from these headers alone, without the person's `own` addresses. Null
 *  when an address in them cannot be read, since the answer would silently miss somebody. */
export function replyRecipients({ from, replyTo, to, cc }: ReplyHeaders, own: readonly string[]): People | null {
  const asked = addressesOf(replyTo ?? ""), sender = addressesOf(from), others = addressesOf(...to), copies = addressesOf(...cc);
  if (sender.length !== 1 || [asked, sender, others, copies].flat().includes("")) return null;
  const people = peopleOf([...(asked.length ? asked : sender), ...others], copies, own);
  return people && { ...people, ...(asked.length && asked.join() !== sender.join() ? { replyTo: asked.join(", ") } : {}) };
}

/** Whether the person's account wrote it. Their other addresses do not tell: a website's form may send from them. */
const isMine = ({ from, sent }: { from: string; sent?: boolean }, own: readonly string[]) => sent === true || isOneOf(addressIn(from), own.slice(0, 1));

/** An error that names one of these may have come after the email went out, whatever else it says. */
const UNSURE = /\b(?:sent|delivered|queued|accepted|created|successfully|but)\b|time[ds]?[ -]?out|deadline|gateway|\b5\d\d\b|internal|unavailable|network|hang up|abort|\breset\b|ECONN/i;
const REFUSED = /\b(?:401|403|429)\b|\binvalid[ _](?:argument|request|parameter|value|thread|recipient|to header|cc header)|requested entity was not found|\bthread\b.*\bnot found|\binsufficient (?:permission|authentication scope)|\bpermission[ _]denied\b/i;

const gmailSender: Sender = {
  tool: "GMAIL_REPLY_TO_THREAD",
  async people(reads, itemId, own) {
    const headers = await reads.replyHeaders(itemId);
    return headers && replyRecipients(headers, own);
  },
  again: (to, own) => peopleOf(to, [], own),
  async delivered(reads, subjectId, since, own) {
    const { messages, whole } = await reads.gmailThread(subjectId, since), list = messages.filter((message) => !message.draft);
    // One without a time could be the newest.
    return { list: list.map((message) => ({ id: message.id, at: message.at, mine: isMine(message, own) })), whole: whole && list.every((message) => message.at > 0) };
  },
  // Gmail quotes the thread's last message below this, and would add the signature without a word.
  args: ({ subjectId, to: [first, ...rest], cc, text, timezone }) => ({
    user_id: "me", thread_id: subjectId, recipient_email: first, extra_recipients: rest, cc, message_body: text, is_html: false, include_signature: false, timezone,
  }),
  sent({ accountId, subjectId, to, cc, title }, answer) {
    const { conversationId = subjectId, messageId } = mailIds(answer);
    return { app: "gmail", account: accountId, to: [...to, ...cc], subject: title, conversationId, ...(messageId ? { messageId } : {}) };
  },
  refused: (error) => REFUSED.test(error) && !UNSURE.test(error),
  unknown: "watch.card.emailUnknown",
  adds: "watch.card.emailQuoted",
};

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
    const headers = record(data.payload)?.headers, labels = data.label_ids ?? data.labelIds;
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
      ...(Array.isArray(labels) && labels.includes("SENT") ? { sent: true } : {}),
    };
  },
  neverNews(happening, own, followed) {
    const from = addressIn(happening.from);
    if (isMine(happening, own)) return true;
    if (!BOUNCE_SENDER.test(from) && answersItself(happening)) return true;
    // A list or no-reply sender in a followed conversation can be the answer, or the bounce.
    return !followed && (happening.bulk === true || automatedSender(happening.from));
  },
  answers: (happening, followed) => {
    const subject = subjectKey(happening.title);
    return subject !== "" && subject === subjectKey(followed.title) && isOneOf(addressIn(happening.from), followed.to);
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
  // Outlook's reply tool takes no list of people, so what a card shows could differ from who gets it.
  sender: (app) => (app === GMAIL_APP ? gmailSender : null),
  redraft: (app) => (app === GMAIL_APP ? "a Gmail draft in the same thread, to the same people, so the person gets a card to send it from" : "text in this chat"),
  // Outlook's own address is not read: its sent folder tells what the person wrote.
  async own(reads, app) {
    if (app !== GMAIL_APP) return { own: [], whole: true };
    // A bot may lack the tool for the others, and none of its other work needs them.
    const [address, others] = await Promise.all([reads.address(), reads.sendAs().catch(() => null)]);
    return { own: [...new Set([address, ...others ?? []].map((one) => one.toLowerCase()))], whole: others !== null };
  },
  mine: isOneOf,
  async read(reads, { app, itemId }) {
    const whole = await (app === GMAIL_APP ? reads.gmailMail(itemId) : reads.outlookMail(itemId));
    return whole && { body: bodyText(whole.body), ...(whole.headers.length ? mailFacts(whole.headers) : {}), ...(whole.sent ? { sent: true } : {}) };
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
    const all = await Promise.all(messages.filter((message) => !message.draft).map(async (message) => {
      const mine = isMine(message, own);
      return said(message, mine, message.headers ?? (mine && message.at > since ? (await reads.gmailMail(message.id))?.headers : undefined));
    }));
    return { said: all.filter(({ happening, mine }) => !(mine && answersItself(happening))), whole };
  },
  async since(reads, app, accountId, since, limit, until) {
    const { emails, more } = await (app === GMAIL_APP ? reads.emails(since, limit, until) : reads.outlookFolder("inbox", since, limit, until));
    return { happenings: emails.map((email) => listed(email, app, accountId)), more };
  },
};
