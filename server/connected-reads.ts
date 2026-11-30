// Reads Google Calendar events, Gmail and Outlook headers and, for a one-time code, a single Gmail or Outlook message from the server
// through the connected-apps relay, with no AI turn, as the default connected account of each app, or the one the host
// names when an app has several. Tool names, arguments and answer shapes follow Composio's documentation; the fixtures are
// not yet checked against the live service, so an answer of any other shape is an error, never an empty list.
import { findMeetingLink } from "../shared/meetings.ts";
import { parseMcpResponse } from "./connector-tools-list.ts";

export const READ_APPS = ["gmail", "outlook", "googlecalendar"] as const;
export type ReadApp = (typeof READ_APPS)[number];
export type ConnectedApp = ReadApp | "googletasks";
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

const SIGNED_OUT = /\b(?:unauthori[sz]ed|unauthenticated|invalid[_ ]grant|expired|re-?connect|not connected|no connected account|not active|initiated|initializing|permission denied|forbidden|401|403)\b/i;

/** A read that failed: the app, what went wrong, and whether reconnecting the app is what fixes it. */
export class SourceError extends Error {
  readonly app: ConnectedApp;
  readonly signedOut: boolean;
  /** The read named one of the app's several connected accounts, so that account is the one to check. */
  readonly severalAccounts: boolean;
  readonly timedOut: boolean;
  readonly transport: boolean;
  readonly toolError: boolean;
  constructor(
    app: ConnectedApp,
    message: string,
    severalAccounts = false,
    details: { timedOut?: boolean; transport?: boolean; toolError?: boolean } = {},
  ) {
    super(message);
    this.app = app;
    this.signedOut = SIGNED_OUT.test(message);
    this.severalAccounts = severalAccounts;
    this.timedOut = details.timedOut === true;
    this.transport = details.transport === true;
    this.toolError = details.toolError === true;
    this.name = "SourceError";
  }
}

export const CALENDAR_LIST_TOOL = "GOOGLECALENDAR_EVENTS_LIST";
export const CALENDARS_TOOL = "GOOGLECALENDAR_LIST_CALENDARS";
export const TASK_LISTS_TOOL = "GOOGLETASKS_LIST_TASK_LISTS";
export const TASKS_LIST_TOOL = "GOOGLETASKS_LIST_TASKS";
export const TASK_PATCH_TOOL = "GOOGLETASKS_PATCH_TASK";
export const GMAIL_FETCH_TOOL = "GMAIL_FETCH_EMAILS";
export const GMAIL_PROFILE_TOOL = "GMAIL_GET_PROFILE";
export const GMAIL_MESSAGE_TOOL = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID";
export const GMAIL_THREAD_TOOL = "GMAIL_FETCH_MESSAGE_BY_THREAD_ID";
export const OUTLOOK_LIST_TOOL = "OUTLOOK_LIST_MESSAGES";
export const OUTLOOK_MESSAGE_TOOL = "OUTLOOK_GET_MESSAGE";
const CALENDAR_READS_AT_ONCE = 4;
const CALENDAR_PAGES = 20;
const CALENDAR_NAME_MAX = 80;
const TASKS_READS_AT_ONCE = 4;
const TASKS_PAGES = 20;
const TASKS_LIST_NAME_MAX = 120;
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
export const isAddress = (value: string): boolean => ADDRESS.test(value);

/** The tool itself answered that it failed, as opposed to the relay or Composio failing around it. */
class ToolAnswerError extends Error {}
/** The connected-apps service sends an answer past its size limit as a short preview with no data: the read must ask for less. */
class ShortenedAnswerError extends Error {}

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
  if (result?.isError === true) throw new Error(text?.slice(0, 300) || `${slug} failed`);
  if (text === undefined) throw new Error(`${slug}: the answer had no text`);
  let body: Record<string, unknown> | undefined;
  try {
    body = record(JSON.parse(text));
  } catch {
    throw new Error(`${slug}: the answer was not JSON`);
  }
  if (!body) throw new Error(`${slug}: the answer was not an object`);
  if (body.successful === false) throw new Error(String(body.error ?? `${slug} failed`).slice(0, 300));
  const results = record(body.data)?.results;
  if (Array.isArray(results)) {
    const response = record(results.map(record).find((item) => item?.tool_slug === slug)?.response);
    if (!response) throw new Error(`${slug}: missing from the answer`);
    if (response.successful === false) throw new ToolAnswerError(String(response.error ?? `${slug} failed`).slice(0, 300));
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

/** A Gmail message's body text; a message with none to read is an error. */
export function gmailBodyFromData(data: unknown): string {
  const top = record(data);
  const item = record(top?.message) ?? record(top?.response_data) ?? top;
  const payload = record(item?.payload) as GmailPart | undefined;
  const text = gmailPartText(payload, "text/plain") || gmailPartText(payload, "text/html") || (typeof item?.messageText === "string" ? item.messageText : "");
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

export function threadFromData(data: unknown): ThreadMessage[] {
  const list = listIn(data, ["messages"]);
  if (!list) throw new Error("the Gmail thread had no message list");
  const messages = list.flatMap((raw): ThreadMessage[] => {
    const item = record(raw);
    const id = messageId(item);
    return item && id ? [{ id, at: sentAt(item), from: addressIn(senderOf(item)), ...gmailUnread(item) }] : [];
  });
  if (list.length > 0 && messages.length === 0) throw new Error("none of the thread's messages could be read");
  return messages;
}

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

const CALENDAR_HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function calendarChoicesFromData(data: unknown): Array<{ id: string; name: string; primary: boolean; color?: string }> {
  const list = listIn(data, ["items", "calendars"]);
  if (!list) throw new Error("the answer had no calendar list");
  return list.flatMap((raw) => {
    const item = record(raw);
    if (!item || typeof item.id !== "string" || !item.id || item.hidden === true) return [];
    const primary = item.primary === true;
    const role = typeof item.accessRole === "string" ? item.accessRole : "";
    if (!primary && !["owner", "writer", "writerWithoutPrivateAccess", "reader"].includes(role)) return [];
    const color = typeof item.backgroundColor === "string" && CALENDAR_HEX_COLOR.test(item.backgroundColor.trim())
      ? item.backgroundColor.trim()
      : undefined;
    return [{ id: item.id, name: oneLine(item.summary, CALENDAR_NAME_MAX) || item.id, primary, ...(color ? { color } : {}) }];
  });
}

export interface GoogleTaskList {
  id: string;
  title: string;
}

export interface GoogleTaskItem {
  id: string;
  listId: string;
  title: string;
  status: "needsAction" | "completed";
  due?: string;
  completed?: string;
  notes?: string;
}

export interface GoogleTaskPatchResult {
  id: string;
  status: "completed" | "needsAction";
  completed?: string;
}

function emptyTasksEnvelope(data: unknown, keys: readonly string[]): boolean {
  for (const body of [record(data), record(record(data)?.response_data)]) {
    if (!body) continue;
    const hasCollectionKey = keys.some((key) => key in body);
    if (!hasCollectionKey && (typeof body.kind === "string" || typeof body.etag === "string")) {
      return true;
    }
  }
  return false;
}

export function taskListsFromData(data: unknown): GoogleTaskList[] {
  const keys = ["items", "task_lists", "taskLists"] as const;
  const list = listIn(data, keys);
  if (!list) {
    if (emptyTasksEnvelope(data, keys)) return [];
    throw new Error("the Google Tasks answer had no task list array");
  }
  const lists = list.flatMap((raw): GoogleTaskList[] => {
    const item = record(raw);
    if (!item || typeof item.id !== "string" || !item.id.trim()) return [];
    return [{ id: item.id, title: oneLine(item.title, TASKS_LIST_NAME_MAX) || "Tasks" }];
  });
  if (list.length > 0 && lists.length === 0) throw new Error("none of the Google task lists could be read");
  return lists;
}

export function tasksFromData(data: unknown, listId: string): GoogleTaskItem[] {
  const keys = ["tasks", "items"] as const;
  const list = listIn(data, keys);
  if (!list) {
    if (emptyTasksEnvelope(data, keys)) return [];
    throw new Error("the Google Tasks answer had no task array");
  }
  let skipped = 0;
  const items = list.flatMap((raw): GoogleTaskItem[] => {
    const item = record(raw);
    if (!item || typeof item.id !== "string" || !item.id.trim()) return [];
    if (item.deleted === true) {
      skipped += 1;
      return [];
    }
    if (item.status !== "needsAction" && item.status !== "completed") {
      skipped += 1;
      return [];
    }
    const due = typeof item.due === "string" && item.due.trim() ? item.due.trim() : undefined;
    const completed = typeof item.completed === "string" && item.completed.trim() ? item.completed.trim() : undefined;
    const notes = typeof item.notes === "string" && item.notes ? item.notes : undefined;
    return [{
      id: item.id,
      listId,
      title: flat(item.title) || "Untitled task",
      status: item.status,
      ...(due ? { due } : {}),
      ...(completed ? { completed } : {}),
      ...(notes ? { notes } : {}),
    }];
  });
  if (list.length > skipped && items.length === 0) throw new Error("none of the Google tasks could be read");
  return items;
}

export function patchedTaskFromData(data: unknown, expectedTaskId: string): GoogleTaskPatchResult {
  const top = record(data);
  const item = record(top?.task) ?? record(top?.response_data) ?? top;
  if (!item || (item.status !== "completed" && item.status !== "needsAction")) {
    throw new Error("the Google Tasks update answer had no valid task status");
  }
  if (typeof item.id === "string" && item.id && item.id !== expectedTaskId) {
    throw new Error("the Google Tasks update answer returned a different task");
  }
  const completed = typeof item.completed === "string" && item.completed.trim() ? item.completed.trim() : undefined;
  return {
    id: typeof item.id === "string" && item.id ? item.id : expectedTaskId,
    status: item.status,
    ...(completed ? { completed } : {}),
  };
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
type AppAccounts = Partial<Record<ConnectedApp, string>>;

export interface ConnectedReadDeps {
  /** Null when connected apps are not set up here; else which of the read apps are connected. */
  connected(): Promise<Partial<Record<ConnectedApp, boolean>> | null>;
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
  /** Inbox mail since `sinceMs`, newest first, at most `limit`; `more` when there was more than that. */
  emails(sinceMs: number, limit: number): Promise<{ emails: EmailHeader[]; more: boolean }>;
  /** Null only when Gmail says the message is gone. */
  message(messageId: string): Promise<EmailHeader | null>;
  thread(threadId: string): Promise<ThreadMessage[]>;
  /** The connected Gmail account's own address. */
  address(): Promise<string>;
  /** Outlook's inbox since `sinceMs`, newest first, at most `limit`, without bodies. */
  outlookEmails?(sinceMs: number, limit: number): Promise<EmailHeader[]>;
  /** Null only when Outlook says the message is gone. */
  outlookMessage?(messageId: string): Promise<EmailHeader | null>;
}

/** The reads for a one-time code: a message's body, never kept or passed to a bot. */
export interface MailBodySession extends ReadSession {
  selectedCalendarEvents(input: { account?: string; calendarIds: readonly string[]; fromMs: number; toMs: number }): Promise<CalendarEvent[]>;
  calendarChoices(account?: string): Promise<Array<{ id: string; name: string; primary: boolean; color?: string }>>;
  taskLists(account?: string): Promise<GoogleTaskList[]>;
  tasksInList(input: { account?: string; listId: string }): Promise<GoogleTaskItem[]>;
  allTasks(account?: string): Promise<Array<{ list: GoogleTaskList; items: GoogleTaskItem[] }>>;
  completeTask(input: {
    account?: string;
    listId: string;
    taskId: string;
    status?: "completed" | "needsAction";
  }): Promise<GoogleTaskPatchResult>;
  /** Null only when Gmail says the message is gone. */
  messageBody(messageId: string): Promise<string | null>;
  /** Outlook's inbox since `sinceMs`, newest first, at most `limit`, without bodies. */
  outlookEmails(sinceMs: number, limit: number): Promise<EmailHeader[]>;
  /** Null only when Outlook says the message is gone. */
  outlookMessage(messageId: string): Promise<EmailHeader | null>;
  outlookBody(messageId: string): Promise<string>;
}

export interface ConnectedReads {
  connected(): Promise<Partial<Record<ConnectedApp, boolean>> | null>;
  /** `botId`: the bot the reads are for, so an account limit of its own picks the account. */
  session(botId?: string): ReadSession;
}

// A 50-email page is past the connected-apps service's size limit and comes back shortened; 20 fits, and a page that
// still comes back shortened is asked again at half the size, down to 5.
const GMAIL_PAGE = 20;
const GMAIL_PAGE_MIN = 5;
const GMAIL_PAGES = 6;

/** The account lookup one multi-request read keeps for all its requests. */
type AccountPin = { accounts?: Promise<AppAccounts> };

const appOf = (slug: string): ConnectedApp => (slug.startsWith("GMAIL_") ? "gmail" : slug.startsWith("OUTLOOK_") ? "outlook" : slug.startsWith("GOOGLETASKS_") ? "googletasks" : "googlecalendar");

export function createConnectedReads(deps: ConnectedReadDeps): Omit<ConnectedReads, "session"> & { session(botId?: string): MailBodySession } {
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS;

  function session(botId?: string): MailBodySession {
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
      let account: string | undefined;
      try {
        signal.throwIfAborted();
        opened ??= open(signal).catch((error: unknown) => {
          opened = undefined;
          throw error;
        });
        const transport = await opened;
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
        if (signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
          throw new SourceError(app, `${slug} did not answer within ${Math.round(readTimeoutMs / 1000)} seconds`, false, { timedOut: true, transport: true });
        }
        if (error instanceof ToolAnswerError) {
          throw new SourceError(app, errorText(error), account !== undefined, { toolError: true });
        }
        // Only the tool's own refusal points at the named account; a relay hiccup (HTTP 5xx) is a later try.
        throw new SourceError(app, errorText(error), false, { transport: true });
      }
    }

    function parsed<T>(app: ConnectedApp, parse: () => T): T {
      try {
        return parse();
      } catch (error) {
        throw new SourceError(app, errorText(error));
      }
    }

    function requireFinite(app: ConnectedApp, ...times: number[]): void {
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

    async function calendarEventPages(calendarId: string, owned: boolean, fromMs: number, toMs: number, signal: AbortSignal, pin: AccountPin, showDeleted = false): Promise<CalendarEvent[]> {
      const results: CalendarEvent[] = [];
      const seen = new Set<string>();
      let page: string | undefined;
      let size = 100;
      for (let pages = 0; pages < CALENDAR_PAGES;) {
        const args = {
          calendarId, timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(),
          singleEvents: true, orderBy: "startTime", maxResults: size, ...(showDeleted ? { showDeleted: true } : {}), ...(page ? { pageToken: page } : {}),
        };
        const data = await call(CALENDAR_LIST_TOOL, args, { signal, pin, shortened: size > GMAIL_PAGE_MIN });
        if (data === SHORTENED) {
          size = Math.max(GMAIL_PAGE_MIN, Math.floor(size / 2));
          continue;
        }
        results.push(...parsed("googlecalendar", () => eventsFromData(data, { id: calendarId, owned })));
        pages++;
        page = nextPageOf(data);
        if (!page) return results;
        if (seen.has(page)) throw new SourceError("googlecalendar", `${CALENDAR_LIST_TOOL}: repeated page token`);
        seen.add(page);
      }
      throw new SourceError("googlecalendar", `${CALENDAR_LIST_TOOL}: too many pages to read completely`);
    }

    async function taskListPages(signal: AbortSignal, pin: AccountPin): Promise<GoogleTaskList[]> {
      const results: GoogleTaskList[] = [];
      const seen = new Set<string>();
      let page: string | undefined;
      for (let index = 0; index < TASKS_PAGES; index++) {
        const pageArgs: Record<string, unknown> = { maxResults: 100, ...(page ? { pageToken: page } : {}) };
        const data = await call(TASK_LISTS_TOOL, pageArgs, { signal, pin });
        results.push(...parsed("googletasks", () => taskListsFromData(data)));
        page = nextPageOf(data);
        if (!page) return results;
        if (seen.has(page)) throw new SourceError("googletasks", `${TASK_LISTS_TOOL}: repeated page token`);
        seen.add(page);
      }
      throw new SourceError("googletasks", `${TASK_LISTS_TOOL}: too many pages to read completely`);
    }

    async function taskPages(listId: string, signal: AbortSignal, pin: AccountPin): Promise<GoogleTaskItem[]> {
      const results: GoogleTaskItem[] = [];
      const seen = new Set<string>();
      let page: string | undefined;
      let size = 100;
      let includeAssigned = true;
      for (let pages = 0; pages < TASKS_PAGES;) {
        const args: Record<string, unknown> = {
          tasklist_id: listId,
          maxResults: size,
          showCompleted: true,
          showDeleted: false,
          showHidden: true,
          ...(includeAssigned ? { showAssigned: true } : {}),
          ...(page ? { pageToken: page } : {}),
        };
        let data: unknown;
        try {
          data = await call(TASKS_LIST_TOOL, args, { signal, pin, shortened: size > GMAIL_PAGE_MIN });
        } catch (error) {
          if (
            includeAssigned &&
            error instanceof SourceError &&
            error.toolError &&
            /showAssigned/i.test(error.message) &&
            /unexpected|extra|unknown|invalid|additional|not permitted/i.test(error.message)
          ) {
            includeAssigned = false;
            continue;
          }
          throw error;
        }
        if (data === SHORTENED) {
          size = Math.max(GMAIL_PAGE_MIN, Math.floor(size / 2));
          continue;
        }
        results.push(...parsed("googletasks", () => tasksFromData(data, listId)));
        pages++;
        page = nextPageOf(data);
        if (!page) return results;
        if (seen.has(page)) throw new SourceError("googletasks", `${TASKS_LIST_TOOL}: repeated page token`);
        seen.add(page);
      }
      throw new SourceError("googletasks", `${TASKS_LIST_TOOL}: too many pages to read completely`);
    }

    return {
      async taskLists(account) {
        if (account !== undefined && !account.trim()) {
          throw new SourceError("googletasks", "A valid account is required");
        }
        const signal = AbortSignal.timeout(readTimeoutMs);
        const pin: AccountPin = { accounts: Promise.resolve(account ? { googletasks: account } : {}) };
        return taskListPages(signal, pin);
      },
      async tasksInList({ account, listId }) {
        if ((account !== undefined && !account.trim()) || !listId.trim()) {
          throw new SourceError("googletasks", "A valid account and task list ID are required");
        }
        const signal = AbortSignal.timeout(readTimeoutMs);
        const pin: AccountPin = { accounts: Promise.resolve(account ? { googletasks: account } : {}) };
        return taskPages(listId, signal, pin);
      },
      async allTasks(account) {
        if (account !== undefined && !account.trim()) {
          throw new SourceError("googletasks", "A valid account is required");
        }
        const failed = new AbortController();
        const signal = AbortSignal.any([AbortSignal.timeout(readTimeoutMs), failed.signal]);
        const pin: AccountPin = { accounts: Promise.resolve(account ? { googletasks: account } : {}) };
        const lists = await taskListPages(signal, pin);
        return inParallel(lists, TASKS_READS_AT_ONCE, async (list) => {
          try {
            return { list, items: await taskPages(list.id, signal, pin) };
          } catch (error) {
            failed.abort();
            throw error;
          }
        });
      },
      async completeTask({ account, listId, taskId, status = "completed" }) {
        if ((account !== undefined && !account.trim()) || !listId.trim() || !taskId.trim()) {
          throw new SourceError("googletasks", "A valid account, task list ID, and task ID are required");
        }
        const signal = AbortSignal.timeout(readTimeoutMs);
        const pin: AccountPin = { accounts: Promise.resolve(account ? { googletasks: account } : {}) };
        const data = await call(TASK_PATCH_TOOL, {
          tasklist_id: listId,
          task_id: taskId,
          status,
        }, { signal, pin });
        const patched = parsed("googletasks", () => patchedTaskFromData(data, taskId));
        if (patched.status !== status) {
          throw new SourceError("googletasks", `Google Tasks did not confirm status ${status}`);
        }
        return patched;
      },
      async calendarChoices(account) {
        const signal = AbortSignal.timeout(readTimeoutMs);
        const pin: AccountPin = { accounts: Promise.resolve(account ? { googlecalendar: account } : {}) };
        return calendarPages(CALENDARS_TOOL, {}, calendarChoicesFromData, signal, pin);
      },
      async selectedCalendarEvents({ account, calendarIds, fromMs, toMs }) {
        requireFinite("googlecalendar", fromMs, toMs);
        if ((account !== undefined && !account.trim()) || calendarIds.some((id) => !id.trim())) {
          throw new SourceError("googlecalendar", "A valid account and calendar IDs are required");
        }
        if (toMs <= fromMs || toMs - fromMs > 93 * 24 * 60 * 60 * 1000 || calendarIds.length > 50) {
          throw new SourceError("googlecalendar", "The calendar request exceeds the supported range");
        }
        const failed = new AbortController();
        const signal = AbortSignal.any([AbortSignal.timeout(readTimeoutMs), failed.signal]);
        const pin: AccountPin = { accounts: Promise.resolve(account ? { googlecalendar: account } : {}) };
        const calendars = [...new Set(calendarIds)];
        const results = await inParallel(calendars, CALENDAR_READS_AT_ONCE, async (id) => {
          try {
            return await calendarEventPages(id, false, fromMs, toMs, signal, pin);
          } catch (error) {
            failed.abort();
            throw error;
          }
        });
        return results.flat();
      },
      async events(fromMs, toMs) {
        requireFinite("googlecalendar", fromMs, toMs);
        const failed = new AbortController();
        const signal = AbortSignal.any([AbortSignal.timeout(readTimeoutMs), failed.signal]);
        const pin: AccountPin = {};
        const listed = await calendarPages(CALENDARS_TOOL, {}, calendarsFromData, signal, pin);
        const read = [...(listed.some((calendar) => calendar.primary) ? [] : [PRIMARY_CALENDAR]), ...listed.filter((calendar) => calendar.read)];
        const perCalendar = await inParallel(read, CALENDAR_READS_AT_ONCE, async (calendar) => {
          try {
            return await calendarEventPages(calendar.id, calendar.owned, fromMs, toMs, signal, pin, true);
          } catch (error) {
            failed.abort();
            throw new SourceError("googlecalendar", `calendar ${calendar.name}: ${errorText(error)}`, error instanceof SourceError && error.severalAccounts);
          }
        });
        return perCalendar.flat();
      },
      async emails(sinceMs, limit) {
        requireFinite("gmail", sinceMs);
        const found: EmailHeader[] = [];
        let page: string | undefined;
        let size = GMAIL_PAGE;
        const pin: AccountPin = {};
        // Only whole pages count toward GMAIL_PAGES; a shortened answer is asked again smaller, at most twice per read.
        for (let pages = 0; pages < GMAIL_PAGES;) {
          const data = await call(GMAIL_FETCH_TOOL, {
            user_id: "me", query: `in:inbox after:${seconds(sinceMs)} -category:promotions -category:social`,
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
      },
      async message(id) {
        const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "metadata" }, { gone: messageGone });
        return data === GONE ? null : parsed("gmail", () => messageFromData(data));
      },
      async messageBody(id) {
        const data = await call(GMAIL_MESSAGE_TOOL, { user_id: "me", message_id: id, format: "full" }, { gone: messageGone });
        return data === GONE ? null : parsed("gmail", () => gmailBodyFromData(data));
      },
      async thread(threadId) {
        const data = await call(GMAIL_THREAD_TOOL, { user_id: "me", thread_id: threadId });
        return parsed("gmail", () => threadFromData(data));
      },
      async address() {
        const data = await call(GMAIL_PROFILE_TOOL, { user_id: "me" });
        return parsed("gmail", () => profileFromData(data));
      },
      async outlookEmails(sinceMs, limit) {
        requireFinite("outlook", sinceMs);
        let size = limit;
        const pin: AccountPin = {};
        for (;;) {
          const data = await call(OUTLOOK_LIST_TOOL, {
            user_id: "me", folder: "inbox", top: size, received_date_time_ge: new Date(sinceMs).toISOString(),
            select: ["id", "subject", "from", "receivedDateTime", "bodyPreview", "conversationId", "webLink", "isRead"],
          }, { shortened: size > GMAIL_PAGE_MIN, pin });
          if (data === SHORTENED) {
            size = Math.max(GMAIL_PAGE_MIN, Math.floor(size / 2));
            continue;
          }
          return parsed("outlook", () => outlookMessagesFromData(data));
        }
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

  return { connected: () => deps.connected(), session };
}
