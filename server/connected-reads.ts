// Reads Google Calendar events, Gmail and Outlook headers and, for a one-time code, a single Gmail or Outlook message from the server
// through the connected-apps relay, with no AI turn, as the default connected account of each app, or the one the host
// names when an app has several. Tool names, arguments and answer shapes follow Composio's documentation; the fixtures are
// not yet checked against the live service, so an answer of any other shape is an error, never an empty list.
import { findMeetingLink } from "../shared/meetings.ts";
import { parseMcpResponse } from "./connector-tools-list.ts";

export const READ_APPS = ["gmail", "outlook", "googlecalendar"] as const;
export type ReadApp = (typeof READ_APPS)[number];
export type MailApp = "gmail" | "outlook";

export interface CalendarEvent {
  id: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  /** Google Calendar's Show me as Available: this event does not block time. */
  transparent?: boolean;
  status: "confirmed" | "tentative" | "cancelled";
  selfDeclined: boolean;
  attendees: Array<{ email: string; name?: string; self: boolean; organizer: boolean; response?: string }>;
  seriesId?: string;
  joinUrl?: string;
  location?: string;
  description?: string;
  calendarId?: string;
  ownedCalendar?: boolean;
  iCalUID?: string;
  originalStart?: number;
  organizer?: string;
}

export interface EmailHeader {
  id: string;
  threadId: string;
  at: number;
  from: string;
  subject: string;
  preview: string;
  app?: MailApp;
  /** Outlook's own web address for the message. */
  link?: string;
  /** False once the person has read it; left out when the app did not say. */
  unread?: boolean;
}

export interface ThreadMessage {
  id: string;
  at: number;
  /** The sender's lower-case address, or "" when the answer named none. */
  from: string;
  unread?: boolean;
}

/** A thread's message for a bot that watches a mailbox. `headers` is left out when the answer carried none. */
export interface ThreadMail extends EmailHeader {
  sent?: true;
  draft?: true;
  headers?: unknown[];
}

const SIGNED_OUT = /\b(?:unauthori[sz]ed|unauthenticated|invalid[_ ]grant|expired|re-?connect|not connected|no connected account|not active|initiated|initializing|permission denied|forbidden|401|403)\b/i;

/** A read that failed: the app, what went wrong, and whether reconnecting the app is what fixes it. */
export class SourceError extends Error {
  readonly app: ReadApp;
  readonly signedOut: boolean;
  /** The read named one of the app's several connected accounts, so that account is the one to check. */
  readonly severalAccounts: boolean;
  constructor(app: ReadApp, message: string, severalAccounts = false) {
    super(message);
    this.app = app;
    this.signedOut = SIGNED_OUT.test(message);
    this.severalAccounts = severalAccounts;
    this.name = "SourceError";
  }
}

export const CALENDAR_LIST_TOOL = "GOOGLECALENDAR_EVENTS_LIST";
export const CALENDARS_TOOL = "GOOGLECALENDAR_LIST_CALENDARS";
export const GMAIL_FETCH_TOOL = "GMAIL_FETCH_EMAILS";
export const GMAIL_PROFILE_TOOL = "GMAIL_GET_PROFILE";
export const GMAIL_SEND_AS_TOOL = "GMAIL_LIST_SEND_AS";
export const GMAIL_MESSAGE_TOOL = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID";
export const GMAIL_THREAD_TOOL = "GMAIL_FETCH_MESSAGE_BY_THREAD_ID";
export const OUTLOOK_LIST_TOOL = "OUTLOOK_LIST_MESSAGES";
export const OUTLOOK_MESSAGE_TOOL = "OUTLOOK_GET_MESSAGE";
const CALENDAR_READS_AT_ONCE = 4;
const CALENDAR_PAGES = 20;
const CALENDAR_NAME_MAX = 80;
const GOOGLE_NOT_FOUND = /\brequested entity was not found\b/i;
const MESSAGE_WORD = /\b(?:message|email|thread)\b/i;
const MISSING_WORD = /\b(?:not found|deleted|no longer exists)\b/i;
const OTHER_SUBJECT = /\b(?:account|connect|o?auth|token|permission|scope|credential|tool|integration)/i;
const MULTI_EXECUTE = "COMPOSIO_MULTI_EXECUTE_TOOL";
const CALL_ID = "omb-check-call";
const PREVIEW_MAX = 300;
const ADDRESS = /^[\w.+][\w.+-]*@[\w-]+(?:\.[\w-]+)+$/;
const PRIMARY_CALENDAR = { id: "primary", name: "primary", primary: true, owned: true, read: true } as const;
const GONE = Symbol("gone");
const SHORTENED = Symbol("shortened");

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const flat = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const seconds = (ms: number): number => Math.floor(ms / 1000);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The tool itself answered that it failed, as opposed to the relay or Composio failing around it. */
export class ToolAnswerError extends Error {}
/** The whole call answered so without the tool's own failure, which says nothing sure about that tool. */
export class BatchAnswerError extends ToolAnswerError {}
/** Words of an error that may have come after the email went out, whatever else it says. */
const UNSURE = /\b(?:sent|delivered|dispatched|posted|submitted|queued|accepted|created|saved|completed?|done|success\w*|succeed\w*|(?:gone|went) out|on its way|but)\b|time[ds]?[ -]?out|deadline|gateway|\b5\d\d\b|internal|unavailable|network|hang up|abort|\breset\b|ECONN/i;
/** Only in its first sentence: one that begins with something else tells of a later step. */
const REFUSED = /^[^.,;\n]*(?:\b(?:401|403|429)\b|\binvalid[ _](?:argument|request|parameter|value|thread|recipient|to header|cc header)|requested entity was not found|\bthread\b.*\bnot found|\binsufficient (?:permission|authentication scope)|\bpermission[ _]denied\b)/i;
/** Whether Gmail surely refused before it sent anything. After any other error of a send the email may have gone out. */
export const gmailRefused = (error: unknown): boolean =>
  error instanceof ToolAnswerError && !(error instanceof BatchAnswerError) && REFUSED.test(error.message) && !UNSURE.test(error.message);
/** The connected-apps service sends an answer past its size limit as a short preview with no data: the read must ask for less. */
export class ShortenedAnswerError extends Error {}

/** Whether a Gmail tool's own error says the message asked for is missing, while naming no account, connection, token,
 * permission or tool. */
export function messageGone(toolError: string): boolean {
  if (OTHER_SUBJECT.test(toolError)) return false;
  return GOOGLE_NOT_FOUND.test(toolError) || (MESSAGE_WORD.test(toolError) && MISSING_WORD.test(toolError));
}

async function inParallel<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** One tool's `data` from a tools/call answer, multi-execute or direct. Anything else throws. */
export function toolData(slug: string, frame: Record<string, unknown> | null): unknown {
  if (!frame) throw new Error(`${slug}: no answer`);
  const rpcError = record(frame.error)?.message;
  if (typeof rpcError === "string") throw new Error(rpcError.slice(0, 300));
  const result = record(frame.result);
  const parts = Array.isArray(result?.content) ? result.content : [];
  const text = parts.map(record).find((part) => typeof part?.text === "string")?.text as string | undefined;
  let json: unknown;
  let readable = text !== undefined;
  try {
    json = JSON.parse(text ?? "");
  } catch {
    readable = false;
  }
  const body = record(json), results = record(body?.data)?.results;
  const response = Array.isArray(results) ? record(results.map(record).find((item) => item?.tool_slug === slug)?.response) : undefined;
  // First, as the service also says a tool's own failure at the top, for the whole call.
  if (response?.successful === false) throw new ToolAnswerError(String(response.error ?? `${slug} failed`).slice(0, 300));
  if (result?.isError === true) throw new Error(text?.slice(0, 300) || `${slug} failed`);
  if (text === undefined) throw new Error(`${slug}: the answer had no text`);
  if (!readable) throw new Error(`${slug}: the answer was not JSON`);
  if (!body) throw new Error(`${slug}: the answer was not an object`);
  if (body.successful === false) throw new BatchAnswerError(String(body.error ?? `${slug} failed`).slice(0, 300));
  if (Array.isArray(results)) {
    if (!response) throw new Error(`${slug}: missing from the answer`);
    if (!("data" in response)) {
      if ("data_preview" in response) throw new ShortenedAnswerError(`${slug}: the answer was too large and came back shortened; ask for fewer`);
      throw new Error(`${slug}: the answer had no data`);
    }
    return response.data;
  }
  if (!("data" in body)) throw new Error(`${slug}: the answer had no data`);
  return body.data;
}

function listIn(data: unknown, keys: readonly string[]): unknown[] | null {
  if (Array.isArray(data)) return data;
  for (const body of [record(data), record(record(data)?.response_data)]) {
    for (const key of keys) if (Array.isArray(body?.[key])) return body[key] as unknown[];
  }
  return null;
}

function headerValue(item: Record<string, unknown>, name: string): string | undefined {
  const headers = record(item.payload)?.headers;
  const value = (Array.isArray(headers) ? headers : []).map(record).find((header) => typeof header?.name === "string" && header.name.toLowerCase() === name)?.value;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sentAt(item: Record<string, unknown>): number {
  const at = typeof item.messageTimestamp === "string" ? Date.parse(item.messageTimestamp)
    : typeof item.internalDate === "string" || typeof item.internalDate === "number" ? Number(item.internalDate) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

function senderOf(item: Record<string, unknown>): string {
  return flat(item.sender ?? item.from ?? headerValue(item, "from"));
}

function oneLine(value: unknown, max: number): string {
  return Array.from(flat(typeof value === "string" ? value.replace(/[^\P{C}\s]/gu, "") : "")).slice(0, max).join("").trim();
}

/** The lower-case address in a From line, or "" when it holds none. */
export function addressIn(sender: string): string {
  const candidate = (/<([^<>\s]+)>/.exec(sender)?.[1] ?? sender).trim().toLowerCase();
  return ADDRESS.test(candidate) ? candidate : "";
}

/** The entries of address lines ("Ana <ana@x.com>, ben@x.com"), split on commas outside quotes. One whose quote never closes takes the rest. */
export const addressEntries = (...lines: string[]): string[] =>
  lines.flatMap((line) => line.match(/(?:"(?:\\.|[^"\\])*(?:"|\\?$)|[^",])+/g) ?? []).map((one) => one.trim()).filter(Boolean);

/** The address of each entry of address lines, or "" for one that cannot be read. The last one in angle brackets outside
 *  quotes: a name may be made to look like an address. */
export const addressesOf = (...lines: string[]): string[] => addressEntries(...lines).filter((one) => one.includes("@")).map((one) => {
  const bare = one.replace(/"(?:\\.|[^"\\])*"/g, "");
  return bare.includes('"') ? "" : addressIn(/<([^<>]*)>\s*$/.exec(bare)?.[1] ?? bare);
});

function calendarEvent(raw: unknown, calendar: { id: string; owned: boolean }): CalendarEvent | null {
  const item = record(raw);
  if (!item || typeof item.id !== "string" || !item.id) return null;
  const start = record(item.start);
  const end = record(item.end);
  const allDay = typeof start?.date === "string" && typeof start?.dateTime !== "string";
  const startMs = Date.parse(String(start?.dateTime ?? start?.date ?? ""));
  if (!Number.isFinite(startMs)) return null;
  const endMs = Date.parse(String(end?.dateTime ?? end?.date ?? ""));
  const attendees = (Array.isArray(item.attendees) ? item.attendees : []).flatMap((rawAttendee) => {
    const attendee = record(rawAttendee);
    if (!attendee || typeof attendee.email !== "string" || attendee.resource === true) return [];
    return [{
      email: attendee.email.trim().toLowerCase(),
      ...(typeof attendee.displayName === "string" && attendee.displayName.trim() ? { name: flat(attendee.displayName) } : {}),
      self: attendee.self === true,
      organizer: attendee.organizer === true,
      ...(typeof attendee.responseStatus === "string" ? { response: attendee.responseStatus } : {}),
    }];
  });
  const video = (Array.isArray(record(item.conferenceData)?.entryPoints) ? record(item.conferenceData)!.entryPoints as unknown[] : [])
    .map(record).find((entry) => entry?.entryPointType === "video" && typeof entry.uri === "string")?.uri;
  const location = typeof item.location === "string" && item.location.trim() ? item.location.trim() : undefined;
  const original = record(item.originalStartTime);
  const originalStart = Date.parse(String(original?.dateTime ?? original?.date ?? ""));
  const organizer = record(item.organizer)?.email;
  const joinUrl = [item.hangoutLink, video, location].find((value): value is string => typeof value === "string" && /^https:\/\/\S+$/i.test(value.trim()))
    ?? findMeetingLink(typeof item.description === "string" ? item.description : undefined) ?? undefined;
  return {
    id: item.id,
    title: flat(item.summary) || "Untitled meeting",
    start: startMs,
    end: Number.isFinite(endMs) ? endMs : startMs,
    allDay,
    ...(item.transparency === "transparent" ? { transparent: true } : {}),
    status: item.status === "cancelled" || item.status === "tentative" ? item.status : "confirmed",
    selfDeclined: attendees.some((attendee) => attendee.self && attendee.response === "declined"),
    attendees,
    ...(typeof item.recurringEventId === "string" ? { seriesId: item.recurringEventId } : {}),
    ...(joinUrl ? { joinUrl: joinUrl.trim() } : {}),
    ...(location ? { location } : {}),
    ...(typeof item.description === "string" && item.description.trim() ? { description: item.description } : {}),
    calendarId: calendar.id,
    ownedCalendar: calendar.owned,
    ...(typeof item.iCalUID === "string" && item.iCalUID ? { iCalUID: item.iCalUID } : {}),
    ...(Number.isFinite(originalStart) ? { originalStart } : {}),
    ...(typeof organizer === "string" && organizer.trim() ? { organizer: organizer.trim().toLowerCase() } : {}),
  };
}

export function eventsFromData(data: unknown, calendar: { id: string; owned: boolean }): CalendarEvent[] {
  const list = listIn(data, ["items", "events"]);
  if (!list) throw new Error("the calendar answer had no event list");
  let cancelledDropped = 0;
  const events = list.flatMap((raw) => {
    const event = calendarEvent(raw, calendar);
    if (!event && record(raw)?.status === "cancelled") cancelledDropped += 1;
    return event ? [event] : [];
  });
  if (list.length > cancelledDropped && events.length === 0) throw new Error("none of the calendar events could be read");
  return events;
}

function messageId(item: Record<string, unknown> | undefined): string | undefined {
  const id = item?.messageId ?? item?.id;
  return typeof id === "string" && id ? id : undefined;
}

/** Gmail's read state from the message's labels; nothing when the answer carried no labels. */
function gmailUnread(item: Record<string, unknown>): { unread?: boolean } {
  return Array.isArray(item.labelIds) ? { unread: item.labelIds.includes("UNREAD") } : {};
}

function emailHeader(raw: unknown): EmailHeader | null {
  const item = record(raw);
  const id = messageId(item);
  if (!item || !id) return null;
  const preview = record(item.preview);
  return {
    id,
    threadId: typeof item.threadId === "string" && item.threadId ? item.threadId : id,
    at: sentAt(item),
    from: senderOf(item),
    subject: flat(item.subject ?? preview?.subject ?? headerValue(item, "subject")),
    preview: flat(preview?.body ?? item.snippet ?? item.messageText).slice(0, PREVIEW_MAX),
    ...gmailUnread(item),
  };
}

export function emailsFromData(data: unknown): EmailHeader[] {
  const list = listIn(data, ["messages"]);
  if (!list) throw new Error("the Gmail answer had no message list");
  const headers = list.flatMap((raw) => emailHeader(raw) ?? []);
  if (list.length > 0 && headers.length === 0) throw new Error("none of the Gmail messages could be read");
  return headers;
}

/** Gmail or Calendar's page token for more results, or undefined on the last page. */
export function nextPageOf(data: unknown): string | undefined {
  const token = [record(data), record(record(data)?.response_data)].flatMap((body) => [body?.nextPageToken, body?.next_page_token]).find((value) => typeof value === "string" && value);
  return typeof token === "string" ? token : undefined;
}

export function messageFromData(data: unknown): EmailHeader {
  const top = record(data);
  const header = emailHeader(record(top?.message) ?? record(top?.response_data) ?? top);
  if (!header) throw new Error("the Gmail message could not be read");
  return header;
}

type GmailPart = { mimeType?: unknown; body?: { data?: unknown }; parts?: unknown };

/** The text of a Gmail payload's parts, plain text before HTML. Gmail encodes each part's data as base64url. */
function gmailPartText(part: GmailPart | undefined, mime: string): string {
  if (!part) return "";
  if (part.mimeType === mime && typeof part.body?.data === "string") return Buffer.from(part.body.data, "base64url").toString("utf8");
  return (Array.isArray(part.parts) ? part.parts as GmailPart[] : []).map((child) => gmailPartText(child, mime)).filter(Boolean).join("\n");
}

function gmailText(item: Record<string, unknown> | undefined): string {
  const payload = record(item?.payload) as GmailPart | undefined;
  return gmailPartText(payload, "text/plain") || gmailPartText(payload, "text/html") || (typeof item?.messageText === "string" ? item.messageText : "");
}

/** A whole message; `body` is "" when it has no text, such as a picture alone, and `headers` is empty when the answer named none.
 *  `sent`: this account sent it. */
export interface WholeMail { body: string; headers: unknown[]; sent?: true }

export function gmailMailFromData(data: unknown): WholeMail {
  const top = record(data);
  const item = record(top?.message) ?? record(top?.response_data) ?? top;
  if (!messageId(item)) throw new Error("the Gmail message could not be read");
  const headers = record(item?.payload)?.headers;
  return {
    body: gmailText(item),
    headers: Array.isArray(headers) ? headers : [],
    ...(Array.isArray(item?.labelIds) && item.labelIds.includes("SENT") ? { sent: true } : {}),
  };
}

/** Who a message is from and went to, as its headers say. */
export interface ReplyHeaders { from: string; replyTo?: string; to: string[]; cc: string[]; subject: string }

/** Only the headers are read: a field beside them, or the text, may be anybody's. */
export function replyHeadersFromData(data: unknown): ReplyHeaders {
  const { headers } = gmailMailFromData(data);
  const values = (name: string) => headers.map(record).flatMap((header) => (flat(header?.name).toLowerCase() === name && flat(header?.value) ? [flat(header?.value)] : []));
  const [from] = values("from"), replyTo = values("reply-to").join(", ");
  if (!from) throw new Error("the Gmail message named no sender");
  return { from, ...(replyTo ? { replyTo } : {}), to: addressEntries(...values("to")), cc: addressEntries(...values("cc")), subject: values("subject")[0] ?? "" };
}

/** A Gmail message's body text; a message with none to read is an error. */
export function gmailBodyFromData(data: unknown): string {
  const top = record(data);
  const text = gmailText(record(top?.message) ?? record(top?.response_data) ?? top);
  if (!text.trim()) throw new Error("the Gmail message had no text to read");
  return text;
}

function outlookSender(item: Record<string, unknown>): string {
  const from = record(record(item.from)?.emailAddress);
  const address = typeof from?.address === "string" ? from.address.trim() : "";
  const name = flat(from?.name);
  return name && address && name.toLowerCase() !== address.toLowerCase() ? `${name} <${address}>` : address;
}

function outlookReceivedAt(item: Record<string, unknown>): number {
  const at = typeof item.receivedDateTime === "string" ? Date.parse(item.receivedDateTime) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

function outlookHeader(raw: unknown): EmailHeader | null {
  const item = record(raw);
  if (!item || typeof item.id !== "string" || !item.id) return null;
  const threadId = typeof item.conversationId === "string" && item.conversationId ? item.conversationId : item.id;
  return {
    id: item.id,
    threadId,
    at: outlookReceivedAt(item),
    from: outlookSender(item),
    subject: flat(item.subject),
    preview: flat(item.bodyPreview).slice(0, PREVIEW_MAX),
    app: "outlook",
    ...(typeof item.webLink === "string" && item.webLink ? { link: item.webLink } : {}),
    ...(typeof item.isRead === "boolean" ? { unread: !item.isRead } : {}),
  };
}

export function outlookMessagesFromData(data: unknown): EmailHeader[] {
  const list = listIn(data, ["value", "messages"]);
  if (!list) throw new Error("the Outlook answer had no message list");
  const headers = list.flatMap((raw) => outlookHeader(raw) ?? []);
  if (list.length > 0 && headers.length === 0) throw new Error("none of the Outlook messages could be read");
  return headers.sort((a, b) => b.at - a.at);
}

export function outlookMessageFromData(data: unknown): EmailHeader {
  const top = record(data);
  const header = outlookHeader(record(top?.message) ?? record(top?.response_data) ?? top);
  if (!header) throw new Error("the Outlook message could not be read");
  return header;
}

/** An Outlook message's body text; a message with none to read is an error. */
export function outlookBodyFromData(data: unknown): string {
  const top = record(data);
  const content = record((record(top?.message) ?? record(top?.response_data) ?? top)?.body)?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("the Outlook message had no text to read");
  return content;
}

export function outlookMailFromData(data: unknown): WholeMail {
  const top = record(data);
  const item = record(top?.message) ?? record(top?.response_data) ?? top;
  if (!messageId(item)) throw new Error("the Outlook message could not be read");
  const content = record(item?.body)?.content;
  return { body: typeof content === "string" ? content : "", headers: Array.isArray(item?.internetMessageHeaders) ? item.internetMessageHeaders : [] };
}

function threadMail(raw: unknown): ThreadMail | null {
  const header = emailHeader(raw), item = record(raw), labels: unknown[] = Array.isArray(item?.labelIds) ? item.labelIds : [], headers = record(item?.payload)?.headers;
  return header && { ...header, ...(labels.includes("SENT") ? { sent: true } : {}), ...(labels.includes("DRAFT") ? { draft: true } : {}), ...(Array.isArray(headers) ? { headers } : {}) };
}

export function threadMailFromData(data: unknown): ThreadMail[] {
  const list = listIn(data, ["messages"]);
  if (!list) throw new Error("the Gmail thread had no message list");
  const messages = list.flatMap((raw) => threadMail(raw) ?? []);
  if (list.length > 0 && messages.length === 0) throw new Error("none of the thread's messages could be read");
  return messages;
}

export const threadFromData = (data: unknown): ThreadMessage[] =>
  threadMailFromData(data).map(({ id, at, from, unread }) => ({ id, at, from: addressIn(from), ...(unread === undefined ? {} : { unread }) }));

export function profileFromData(data: unknown): string {
  const address = [record(data), record(record(data)?.response_data)].map((body) => body?.emailAddress).find((value) => typeof value === "string");
  const normalised = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (!ADDRESS.test(normalised)) throw new Error("the Gmail profile had no address");
  return normalised;
}

// Google Calendar's access role for a calendar shared as free/busy only: its events carry no details to read.
const FREE_BUSY_ONLY = "freeBusyReader";

export function calendarsFromData(data: unknown): Array<{ id: string; name: string; primary: boolean; owned: boolean; read: boolean }> {
  const list = listIn(data, ["items", "calendars"]);
  if (!list) throw new Error("the answer had no calendar list");
  const calendars = list.flatMap((raw) => {
    const item = record(raw);
    if (!item || typeof item.id !== "string" || !item.id) return [];
    const primary = item.primary === true;
    return [{
      id: item.id, name: oneLine(item.summary, CALENDAR_NAME_MAX) || item.id, primary,
      owned: primary || item.accessRole === "owner", read: primary || (item.selected === true && item.hidden !== true && item.accessRole !== FREE_BUSY_ONLY),
    }];
  });
  if (list.length > 0 && calendars.length === 0) throw new Error("none of the calendars could be read");
  return calendars;
}

export const READ_TIMEOUT_MS = 60_000;

/** `promise`, or a rejection with the signal's reason once `signal` aborts first (after `onAbort`). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      onAbort();
      reject(signal.reason);
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** The account to name per app, for apps with several connected. */
export type AppAccounts = Partial<Record<ReadApp, string>>;

export interface ConnectedReadDeps {
  /** The account to read for each app with several connected (Composio refuses a read that names none then); an app
   *  with one is left out, and its reads name no account. Asked once per session, with the bot the session reads for. */
  accounts?(botId?: string): Promise<AppAccounts>;
  /** The accounts a read names while that lookup is failing, for a bot limited to some accounts. */
  fallbackAccounts?(botId?: string): AppAccounts;
  relay(payload: unknown, transportSessionId: string | undefined, signal: AbortSignal): Promise<{ status: number; bytes: Uint8Array; transportSessionId?: string }>;
  readTimeoutMs?: number;
}

/** The reads one check makes, over one connected-apps session. */
export interface ReadSession {
  events(fromMs: number, toMs: number): Promise<CalendarEvent[]>;
  /** Inbox mail since `sinceMs`, and nothing after `untilMs`, newest first, at most `limit`; `more` when there was more than that. */
  emails(sinceMs: number, limit: number, untilMs?: number): Promise<{ emails: EmailHeader[]; more: boolean }>;
  /** Null only when Gmail says the message is gone. */
  message(messageId: string): Promise<EmailHeader | null>;
  thread(threadId: string): Promise<ThreadMessage[]>;
  /** The connected Gmail account's own address. */
  address(): Promise<string>;
  /** The same of Outlook's inbox, without bodies. */
  outlookEmails?(sinceMs: number, limit: number, untilMs?: number): Promise<{ emails: EmailHeader[]; more: boolean }>;
  /** Null only when Outlook says the message is gone. */
  outlookMessage?(messageId: string): Promise<EmailHeader | null>;
}

/** The reads for a one-time code: a message's body, never kept or passed to a bot. */
export interface MailBodySession extends ReadSession {
  /** Null only when Gmail says the message is gone. */
  messageBody(messageId: string): Promise<string | null>;
  outlookEmails: NonNullable<ReadSession["outlookEmails"]>;
  /** Null only when Outlook says the message is gone. */
  outlookMessage(messageId: string): Promise<EmailHeader | null>;
  outlookBody(messageId: string): Promise<string>;
}

/** The reads for a bot that watches a mailbox, never kept past the message about it. */
export interface MailWatchSession extends MailBodySession {
  /** Every address this Gmail account sends from. */
  sendAs(): Promise<string[]>;
  /** Null only when Gmail says the message is gone. */
  gmailMail(messageId: string): Promise<WholeMail | null>;
  /** Null only when Gmail says the message is gone. */
  replyHeaders(messageId: string): Promise<ReplyHeaders | null>;
  /** The thread's messages; of one too large to come back, those since `sinceMs`. `whole`: nothing of that is known to be missing. */
  gmailThread(threadId: string, sinceMs: number): Promise<{ messages: ThreadMail[]; whole: boolean }>;
  /** One Outlook folder between two times, newest first; `more` when there may be more than that. */
  outlookFolder(folder: "inbox" | "sentitems", sinceMs: number, limit: number, untilMs?: number): Promise<{ emails: EmailHeader[]; more: boolean }>;
  /** Null only when Outlook says the message is gone. */
  outlookMail(messageId: string): Promise<WholeMail | null>;
}

export interface ConnectedReads {
  /** `botId`: the bot the reads are for, so an account limit of its own picks the account. `named`: the account to read
   * per app, chosen by the caller; an app it leaves out reads the one the lookup picks. `found`: the caller has looked
   * already, so nothing is looked up; an app `named` leaves out reads the account given here, its only one, or names none. */
  session(botId?: string, named?: AppAccounts, found?: AppAccounts): ReadSession;
}

// A 50-email page is past the connected-apps service's size limit and comes back shortened; 20 fits, and a page that
// still comes back shortened is asked again at half the size, down to 5.
const GMAIL_PAGE = 20;
const GMAIL_PAGE_MIN = 5;
const GMAIL_PAGES = 6;
// Ids alone are small, so Gmail's own limit fits.
const GMAIL_IDS_PAGE = 500;
const THREAD_PAGES = 20;
const THREAD_READS_AT_ONCE = 4;

/** The account lookup one multi-request read keeps for all its requests. */
type AccountPin = { accounts?: Promise<AppAccounts> };

const appOf = (slug: string): ReadApp => (slug.startsWith("GMAIL_") ? "gmail" : slug.startsWith("OUTLOOK_") ? "outlook" : "googlecalendar");

export function createConnectedReads(deps: ConnectedReadDeps): { session(botId?: string, named?: AppAccounts, found?: AppAccounts): MailWatchSession } {
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS;

  function session(botId?: string, named: AppAccounts = {}, found?: AppAccounts): MailWatchSession {
    let opened: Promise<string | undefined> | undefined;
    let accounts: Promise<AppAccounts> | undefined;

    async function open(signal: AbortSignal): Promise<string | undefined> {
      const init = await deps.relay({
        jsonrpc: "2.0", id: "omb-check-init", method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "openmausbot-checks", version: "1" } },
      }, undefined, signal);
      if (init.status !== 200) throw new Error(`connected apps answered HTTP ${init.status}`);
      // Streamable-HTTP MCP servers expect the initialized notification before the first request.
      await deps.relay({ jsonrpc: "2.0", method: "notifications/initialized" }, init.transportSessionId, signal).catch(() => undefined);
      return init.transportSessionId;
    }

    /** One tool's data, GONE when `gone` says the tool's own failure means the thing asked for is missing, or SHORTENED
     *  when `shortened` is set and the answer was too large to come back whole. Calls sharing one `pin` name the same
     *  account, so the pages and calendars of one read all come from one account. */
    async function call(slug: string, args: Record<string, unknown>, options: { signal?: AbortSignal; gone?: (toolError: string) => boolean; shortened?: boolean; pin?: AccountPin } = {}): Promise<unknown> {
      const { gone, shortened, pin, signal = AbortSignal.timeout(readTimeoutMs) } = options;
      const app = appOf(slug);
      const chosen: string | undefined = Object.hasOwn(named, app) ? named[app] : undefined;
      const only = chosen === undefined ? found?.[app] : undefined;
      let account = chosen ?? only;
      try {
        signal.throwIfAborted();
        opened ??= open(signal).catch((error: unknown) => {
          opened = undefined;
          throw error;
        });
        const transport = await opened;
        if (account === undefined && !found) {
          // A failed lookup reads as the fallback (no account named, unless the bot is limited to some) and is asked again
          // on the next read, not kept for the session.
          const lookup = pin?.accounts ?? (accounts ??= deps.accounts?.(botId).catch((): AppAccounts => {
            accounts = undefined;
            return deps.fallbackAccounts?.(botId) ?? {};
          }) ?? Promise.resolve<AppAccounts>({}));
          if (pin) pin.accounts = lookup;
          // The lookup counts toward this read's time limit; one that runs out is dropped so the next read asks again.
          account = (await untilAborted(lookup, signal, () => {
            if (accounts === lookup) accounts = undefined;
          }))[app];
        }
        const answer = await deps.relay({
          jsonrpc: "2.0", id: CALL_ID, method: "tools/call",
          params: { name: MULTI_EXECUTE, arguments: { tools: [{ tool_slug: slug, arguments: args, ...(account ? { account } : {}) }] } },
        }, transport, signal);
        if (answer.status !== 200) throw new Error(`${slug} answered HTTP ${answer.status}`);
        return toolData(slug, parseMcpResponse(new TextDecoder().decode(answer.bytes), CALL_ID));
      } catch (error) {
        if (error instanceof SourceError) throw error;
        if (gone && error instanceof ToolAnswerError && gone(error.message)) return GONE;
        if (shortened && error instanceof ShortenedAnswerError) return SHORTENED;
        if (signal.aborted) throw new SourceError(app, `${slug} did not answer within ${Math.round(readTimeoutMs / 1000)} seconds`);
        // Only the tool's own refusal points at the named account; a relay hiccup (HTTP 5xx) is a later try.
        throw new SourceError(app, errorText(error), account !== only && error instanceof ToolAnswerError);
      }
    }

    function parsed<T>(app: ReadApp, parse: () => T): T {
      try {
        return parse();
      } catch (error) {
        throw new SourceError(app, errorText(error));
      }
    }

    function requireFinite(app: ReadApp, ...times: number[]): void {
      if (times.some((time) => !Number.isFinite(time))) throw new SourceError(app, "the time window was not a finite time");
    }

    async function calendarPages<T>(slug: string, args: Record<string, unknown>, parse: (data: unknown) => T[], signal: AbortSignal, pin: AccountPin): Promise<T[]> {
      const results: T[] = [];
      const seen = new Set<string>();
      let page: string | undefined;
      for (let index = 0; index < CALENDAR_PAGES; index++) {
        const pageArgs = page ? { ...args, [slug === CALENDARS_TOOL ? "page_token" : "pageToken"]: page } : args;
        const data = await call(slug, pageArgs, { signal, pin });
        results.push(...parsed("googlecalendar", () => parse(data)));
        page = nextPageOf(data);
        if (!page) return results;
        if (seen.has(page)) throw new SourceError("googlecalendar", `${slug}: repeated page token`);
        seen.add(page);
      }
      throw new SourceError("googlecalendar", `${slug}: too many pages to read completely`);
    }

    async function gmailInbox(sinceMs: number, limit: number, untilMs?: number): Promise<{ emails: EmailHeader[]; more: boolean }> {
      requireFinite("gmail", sinceMs, untilMs ?? 0);
      // Gmail leaves out the second `before:` names.
      const query = `in:inbox after:${seconds(sinceMs)}${untilMs === undefined ? "" : ` before:${seconds(untilMs) + 1}`} -category:promotions -category:social`;
      const found: EmailHeader[] = [];
      let page: string | undefined;
      let size = GMAIL_PAGE;
      const pin: AccountPin = {};
      // Only whole pages count toward GMAIL_PAGES; a shortened answer is asked again smaller, at most twice per read.
      for (let pages = 0; pages < GMAIL_PAGES;) {
        const data = await call(GMAIL_FETCH_TOOL, {
          user_id: "me", query,
          max_results: size, include_payload: false, verbose: false, ...(page ? { page_token: page } : {}),
        }, { shortened: size > GMAIL_PAGE_MIN, pin });
        if (data === SHORTENED) {
          size = Math.max(GMAIL_PAGE_MIN, Math.floor(size / 2));
          continue;
        }
        pages++;
        found.push(...parsed("gmail", () => emailsFromData(data)));
        page = nextPageOf(data);
        if (!page) break;
      }
      const newest = [...new Map(found.map((email) => [email.id, email])).values()].sort((a, b) => b.at - a.at);
      return { emails: newest.slice(0, limit), more: newest.length > limit || page !== undefined };
    }

    /** The messages of a thread the service cannot give, since `sinceMs`. A list with details leaves out what it could not
     *  read without a word, so everything's ids are listed and the thread's own messages are read one by one. */
    async function largeThread(threadId: string, sinceMs: number, pin: AccountPin): Promise<{ messages: ThreadMail[]; whole: boolean }> {
      requireFinite("gmail", sinceMs);
      const ids = new Set<string>();
      let page: string | undefined, size = GMAIL_IDS_PAGE, whole = true;
      const list = async (): Promise<void> => {
        const data = await call(GMAIL_FETCH_TOOL, {
          user_id: "me", query: `in:anywhere -in:drafts after:${seconds(sinceMs)}`, include_spam_trash: true, ids_only: true, max_results: size, ...(page ? { page_token: page } : {}),
        }, { shortened: size > GMAIL_PAGE_MIN, pin });
        if (data === SHORTENED) {
          size = Math.max(GMAIL_PAGE_MIN, Math.floor(size / 2));
          return list();
        }
        const items = listIn(data, ["messages"]);
        if (!items) throw new SourceError("gmail", "the Gmail answer had no message list");
        for (const item of items.map(record)) {
          const id = messageId(item);
          if (!id || typeof item?.threadId !== "string") whole = false;
          else if (item.threadId === threadId) ids.add(id);
        }
        page = nextPageOf(data);
      };
      for (let pages = 0; pages < THREAD_PAGES && (pages === 0 || page); pages++) await list();
      if (page) whole = false;
      const known = [...ids];
      const messages = await inParallel(known, THREAD_READS_AT_ONCE, async (id) => {
        try {
          const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "metadata" }, { gone: messageGone, pin });
          if (data === GONE) return null;
          const top = record(data), message = threadMail(record(top?.message) ?? record(top?.response_data) ?? top);
          if (message) return message;
        } catch { /* Known to be missing. */ }
        whole = false;
        return null;
      });
      // The newest once more, as one may have come during those reads.
      page = undefined;
      await list().catch(() => { whole = false; });
      if (ids.size > known.length) whole = false;
      return { messages: messages.filter((message) => message !== null), whole };
    }

    /** Reads on when a page had to be made smaller: what did not fit in it is older, and no later read goes back for it. */
    async function outlookFolder(folder: "inbox" | "sentitems", sinceMs: number, limit: number, untilMs?: number): Promise<{ emails: EmailHeader[]; more: boolean }> {
      requireFinite("outlook", sinceMs, untilMs ?? 0);
      const found = new Map<string, EmailHeader>();
      let size = limit, until = untilMs;
      const pin: AccountPin = {};
      for (;;) {
        const data = await call(OUTLOOK_LIST_TOOL, {
          user_id: "me", folder, top: size, received_date_time_ge: new Date(sinceMs).toISOString(),
          ...(until === undefined ? {} : { received_date_time_le: new Date(until).toISOString() }),
          select: ["id", "subject", "from", "receivedDateTime", "bodyPreview", "conversationId", "webLink", "isRead"],
        }, { shortened: size > GMAIL_PAGE_MIN, pin });
        if (data === SHORTENED) {
          size = Math.max(GMAIL_PAGE_MIN, Math.floor(size / 2));
          continue;
        }
        const emails = parsed("outlook", () => outlookMessagesFromData(data)), before = found.size, more = emails.length >= size;
        for (const email of emails) found.set(email.id, email);
        if (!more || found.size >= limit || found.size === before) return { emails: [...found.values()].slice(0, limit), more: more || found.size > limit };
        until = Math.min(...emails.map((email) => email.at));
      }
    }

    return {
      async events(fromMs, toMs) {
        requireFinite("googlecalendar", fromMs, toMs);
        const failed = new AbortController();
        const signal = AbortSignal.any([AbortSignal.timeout(readTimeoutMs), failed.signal]);
        const pin: AccountPin = {};
        const listed = await calendarPages(CALENDARS_TOOL, {}, calendarsFromData, signal, pin);
        const read = [...(listed.some((calendar) => calendar.primary) ? [] : [PRIMARY_CALENDAR]), ...listed.filter((calendar) => calendar.read)];
        const perCalendar = await inParallel(read, CALENDAR_READS_AT_ONCE, async (calendar) => {
          try {
            return await calendarPages(CALENDAR_LIST_TOOL, {
              calendarId: calendar.id, timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(),
              singleEvents: true, orderBy: "startTime", maxResults: 100, showDeleted: true,
            }, (data) => eventsFromData(data, { id: calendar.id, owned: calendar.owned }), signal, pin);
          } catch (error) {
            failed.abort();
            throw new SourceError("googlecalendar", `calendar ${calendar.name}: ${errorText(error)}`, error instanceof SourceError && error.severalAccounts);
          }
        });
        return perCalendar.flat();
      },
      emails: gmailInbox,
      async message(id) {
        const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "metadata" }, { gone: messageGone });
        return data === GONE ? null : parsed("gmail", () => messageFromData(data));
      },
      async messageBody(id) {
        const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "full" }, { gone: messageGone });
        return data === GONE ? null : parsed("gmail", () => gmailBodyFromData(data));
      },
      async gmailMail(id) {
        const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "full" }, { gone: messageGone });
        return data === GONE ? null : parsed("gmail", () => gmailMailFromData(data));
      },
      async replyHeaders(id) {
        const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "metadata" }, { gone: messageGone });
        return data === GONE ? null : parsed("gmail", () => replyHeadersFromData(data));
      },
      async gmailThread(threadId, sinceMs) {
        const found = new Map<string, ThreadMail>(), seen = new Set<string>(), pin: AccountPin = {};
        let whole = true;
        for (let page: string | undefined; ;) {
          let data: unknown;
          try {
            data = await call(GMAIL_THREAD_TOOL, { user_id: "me", thread_id: threadId, ...(page ? { page_token: page } : {}) }, { shortened: true, pin });
            if (data === SHORTENED) return await largeThread(threadId, sinceMs, pin);
            const messages = parsed("gmail", () => threadMailFromData(data));
            whole &&= messages.length === listIn(data, ["messages"])!.length;
            for (const message of messages) found.set(message.id, message);
          } catch (error) {
            if (!page) throw error;
            return { messages: [...found.values()], whole: false };
          }
          page = nextPageOf(data);
          if (!page || seen.has(page) || seen.size === THREAD_PAGES) return { messages: [...found.values()], whole: whole && !page };
          seen.add(page);
        }
      },
      async thread(threadId) {
        const data = await call(GMAIL_THREAD_TOOL, { user_id: "me", thread_id: threadId });
        return parsed("gmail", () => threadFromData(data));
      },
      async address() {
        const data = await call(GMAIL_PROFILE_TOOL, { user_id: "me" });
        return parsed("gmail", () => profileFromData(data));
      },
      async sendAs() {
        const list = listIn(await call(GMAIL_SEND_AS_TOOL, { user_id: "me" }), ["sendAs"]);
        if (!list) throw new SourceError("gmail", "the Gmail answer had no list of addresses");
        return list.map((one) => flat(record(one)?.sendAsEmail)).filter(Boolean);
      },
      outlookEmails: (sinceMs, limit, untilMs) => outlookFolder("inbox", sinceMs, limit, untilMs),
      outlookFolder,
      async outlookMail(id) {
        const data = await call(OUTLOOK_MESSAGE_TOOL, { user_id: "me", message_id: id, select: ["id", "body", "internetMessageHeaders"] }, { gone: messageGone });
        return data === GONE ? null : parsed("outlook", () => outlookMailFromData(data));
      },
      async outlookMessage(id) {
        const data = await call(OUTLOOK_MESSAGE_TOOL, {
          user_id: "me", message_id: id, select: ["id", "subject", "from", "receivedDateTime", "bodyPreview", "conversationId", "webLink", "isRead"],
        }, { gone: messageGone });
        return data === GONE ? null : parsed("outlook", () => outlookMessageFromData(data));
      },
      async outlookBody(id) {
        const data = await call(OUTLOOK_MESSAGE_TOOL, { user_id: "me", message_id: id, select: ["id", "body"] });
        return parsed("outlook", () => outlookBodyFromData(data));
      },
    };
  }

  return { session };
}
