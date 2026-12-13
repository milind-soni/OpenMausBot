// The connected-app actions bots reach for most, under plain names that are the same on every engine: gmail.search_emails,
// gmail.read_email_thread, googlecalendar.list_events. Each runs one Composio tool through COMPOSIO_MULTI_EXECUTE_TOOL,
// so the relay judges it exactly as that tool: its grant, the bot's read or write scope, approval cards.
import { isReadOnlyAction, type ConnectorScopes } from "../shared/connector-scopes.ts";
import type { ConnectorToolGrant } from "../shared/wire.ts";
import { toolData } from "./connected-reads.ts";

/** JSON list of the app tools a bridge offers, by their dotted names. */
export const APP_TOOLS_ENV = "OMB_CONNECTOR_APP_TOOLS";
/** "dotted": offer `gmail.search_emails` itself. Claude Code's tool search finds an MCP tool by its own name, and Claude
 * Code turns the dot into `_` in the name it sends; other engines get `gmail_search_emails`, since some providers refuse a
 * dot in a tool name, and they show the same name either way. */
export const APP_TOOL_NAMES_ENV = "OMB_CONNECTOR_APP_TOOL_NAMES";
const MULTI_EXECUTE = "COMPOSIO_MULTI_EXECUTE_TOOL";
/** Every app tool takes the connected account to use, which a bot limited to some accounts must name. */
const ACCOUNT = { type: "string", description: "Connected account id to use. Needed when this bot may use only certain accounts of the app." };

type Input = Record<string, unknown>;
interface AppTool {
  name: string;
  slug: string;
  description: string;
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  args(input: Input): Record<string, unknown>;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : undefined);
const count = (value: unknown, fallback: number, max: number): number => {
  const n = typeof value === "string" ? Number.parseInt(value, 10) : Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : fallback;
};
const addresses = (value: unknown): string[] | undefined => {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;]/) : [];
  const out = list.map((item) => String(item).trim()).filter(Boolean);
  return out.length ? out : undefined;
};
/** One bare address as Gmail's send-as list holds it: no display name, list, angle brackets or line break, `user@domain.tld`. */
const BARE_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,63}$/;
const MAX_ADDRESS = 254;

/** A call an app tool will not send, with the reason the bot is told. */
export class AppToolRefused extends Error {}

/** The send-as address a bot named, trimmed; undefined when it named none. Anything other than one bare address is refused,
 * so a header can never be smuggled into the sender. */
function sender(value: unknown): string | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return undefined;
  const named = typeof value === "string" && !/[\r\n]/.test(value) ? value.trim() : "";
  if (named.length > MAX_ADDRESS || !BARE_ADDRESS.test(named)) {
    throw new AppToolRefused("gmail.send_email was not sent: `from` must be one bare email address set up as a send-as address in this Gmail, such as team@example.com, with no name, angle brackets, commas or line breaks. Leave `from` out to send from the account's own address.");
  }
  return named;
}

const when = (value: unknown): string | undefined => {
  const raw = text(value);
  if (!raw) return undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString() : raw;
};

export const APP_TOOLS: readonly AppTool[] = [
  {
    name: "gmail.search_emails",
    slug: "GMAIL_FETCH_EMAILS",
    description: "Search the person's Gmail. query takes Gmail search words (from:ada@example.com, subject:invoice, is:unread, newer_than:7d, after:2026/10/01, in:inbox); leave it out for the newest mail. Returns each message's id, thread id, sender, subject, date and a preview. Read one with gmail.read_email, or its whole conversation with gmail.read_email_thread.",
    properties: {
      query: { type: "string", description: "Gmail search, e.g. \"from:ada@example.com newer_than:7d\"." },
      max_results: { type: "integer", minimum: 1, maximum: 50, description: "How many messages, 1 to 50. Default 10." },
      page_token: { type: "string", description: "The nextPageToken of an earlier search, for the next page." },
    },
    args: (input) => ({
      user_id: "me", query: text(input.query ?? input.q) ?? "", max_results: count(input.max_results ?? input.limit, 10, 50),
      include_payload: false, verbose: false, ...(text(input.page_token) ? { page_token: text(input.page_token) } : {}),
    }),
  },
  {
    name: "gmail.read_email",
    slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
    description: "Read one Gmail message in full: headers, text and attachment names. message_id comes from gmail.search_emails.",
    properties: { message_id: { type: "string", description: "The message id." } },
    required: ["message_id"],
    args: (input) => ({ user_id: "me", message_id: text(input.message_id ?? input.id) ?? "", format: "full" }),
  },
  {
    name: "gmail.read_email_thread",
    slug: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
    description: "Read a whole Gmail conversation, every message in it. thread_id comes from gmail.search_emails.",
    properties: { thread_id: { type: "string", description: "The thread id." } },
    required: ["thread_id"],
    args: (input) => ({ user_id: "me", thread_id: text(input.thread_id ?? input.id) ?? "" }),
  },
  {
    name: "gmail.create_draft",
    slug: "GMAIL_CREATE_EMAIL_DRAFT",
    description: "Create a new Gmail draft without sending. For a reply, read the original thread, pass its thread_id and leave the subject out: a subject on a reply starts a new thread and the draft leaves the conversation. Each call creates a separate draft: first check gmail.list_drafts; revise an existing draft with gmail.update_draft and its draft ID. Never use send_email or a reply/send action to save a draft.",
    properties: {
      to: { type: "string", description: "The recipient's address; several separated by commas." },
      subject: { type: "string", description: "The subject of a new draft. Leave out for a reply: with thread_id, a subject starts a new thread instead." },
      body: { type: "string", description: "The text of the email." },
      thread_id: { type: "string", description: "For a reply: the conversation's thread id." },
    },
    required: ["to", "body"],
    args: (input) => {
      const [first, ...rest] = addresses(input.to ?? input.recipient_email) ?? [];
      const subject = text(input.subject);
      return {
        user_id: "me", recipient_email: first ?? "", body: String(input.body ?? ""),
        ...(subject ? { subject } : {}), ...(rest.length ? { extra_recipients: rest } : {}), ...(text(input.thread_id) ? { thread_id: text(input.thread_id) } : {}),
      };
    },
  },
  {
    name: "gmail.list_drafts",
    slug: "GMAIL_LIST_DRAFTS",
    description: "List Gmail drafts with draft IDs and message/thread IDs. Find the intended draft before creating or revising a reply. Follow nextPageToken when needed; read its full content with gmail.read_draft.",
    properties: {
      query: { type: "string", description: "Gmail search, for example subject:invoice." },
      max_results: { type: "integer", minimum: 1, maximum: 100 },
      page_token: { type: "string" },
    },
    args: input => ({ user_id: "me", max_results: count(input.max_results, 20, 100),
      ...(text(input.query) ? { q: text(input.query) } : {}), ...(text(input.page_token) ? { page_token: text(input.page_token) } : {}) }),
  },
  {
    name: "gmail.read_draft",
    slug: "GMAIL_GET_DRAFT",
    description: "Read an existing Gmail draft by draft ID, including its content and thread. A draft ID is different from a message ID. Preserve the existing recipients, subject and thread when revising.",
    properties: { draft_id: { type: "string" } },
    required: ["draft_id"],
    args: input => ({ user_id: "me", draft_id: text(input.draft_id) ?? "", format: "full" }),
  },
  {
    name: "gmail.update_draft",
    slug: "GMAIL_UPDATE_DRAFT",
    description: "Replace an existing Gmail draft in place without sending. Use its draft_id from creation or gmail.list_drafts, not a message ID. Read it first and provide the complete revised content, preserving recipients and thread_id, and the subject only when the draft has one. Never create a replacement if this fails. Verify the result before claiming success.",
    properties: {
      draft_id: { type: "string" }, to: { type: "string" }, subject: { type: "string" }, body: { type: "string" },
      thread_id: { type: "string" }, cc: { type: "string" }, bcc: { type: "string" }, is_html: { type: "boolean" },
    },
    required: ["draft_id", "to", "subject", "body"],
    args: input => {
      const [first, ...rest] = addresses(input.to) ?? [];
      return { user_id: "me", draft_id: text(input.draft_id) ?? "", recipient_email: first ?? "", extra_recipients: rest,
        subject: String(input.subject ?? ""), body: String(input.body ?? ""),
        ...(text(input.thread_id) ? { thread_id: text(input.thread_id) } : {}),
        ...(input.cc !== undefined ? { cc: addresses(input.cc) ?? [] } : {}),
        ...(input.bcc !== undefined ? { bcc: addresses(input.bcc) ?? [] } : {}), is_html: input.is_html === true };
    },
  },
  {
    name: "gmail.send_email",
    slug: "GMAIL_SEND_EMAIL",
    description: "Send an email immediately from the person's Gmail. This is not a draft tool. Only use when the person explicitly asks to send; for a draft use gmail.create_draft or gmail.update_draft.",
    properties: {
      to: { type: "string", description: "The recipient's address; several separated by commas." },
      subject: { type: "string" },
      body: { type: "string", description: "The text of the email." },
      cc: { type: "string", description: "Addresses to copy, separated by commas." },
      from: { type: "string", maxLength: MAX_ADDRESS, description: "One bare send-as address set up in the person's Gmail to send from, such as team@example.com (no name or angle brackets). Default the account's own address." },
    },
    required: ["to", "subject", "body"],
    args: (input) => {
      const [first, ...rest] = addresses(input.to ?? input.recipient_email) ?? [];
      const cc = addresses(input.cc);
      const from = sender(input.from ?? input.from_email);
      return {
        user_id: "me", ...(from ? { from_email: from } : {}), recipient_email: first ?? "", subject: String(input.subject ?? ""), body: String(input.body ?? ""),
        ...(rest.length ? { extra_recipients: rest } : {}), ...(cc ? { cc } : {}),
      };
    },
  },
  {
    name: "googlecalendar.list_events",
    slug: "GOOGLECALENDAR_EVENTS_LIST",
    description: "List the events on the person's Google Calendar between two times, earliest first. Times are ISO 8601, e.g. 2026-10-28T09:00:00+01:00.",
    properties: {
      time_min: { type: "string", description: "Start of the window. Default now." },
      time_max: { type: "string", description: "End of the window." },
      calendar_id: { type: "string", description: "A calendar id from googlecalendar.list_calendars. Default the primary calendar." },
      max_results: { type: "integer", minimum: 1, maximum: 250, description: "Default 50." },
    },
    args: (input) => ({
      calendarId: text(input.calendar_id ?? input.calendarId) ?? "primary", timeMin: when(input.time_min ?? input.timeMin) ?? new Date().toISOString(),
      ...(when(input.time_max ?? input.timeMax) ? { timeMax: when(input.time_max ?? input.timeMax) } : {}),
      singleEvents: true, orderBy: "startTime", maxResults: count(input.max_results, 50, 250),
    }),
  },
  {
    name: "googlecalendar.list_calendars",
    slug: "GOOGLECALENDAR_LIST_CALENDARS",
    description: "List the person's Google calendars, with each one's id.",
    properties: {},
    args: () => ({}),
  },
];

/** The app tool names in a bridge's environment; anything else reads as none. */
export function parseAppToolsEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string" && APP_TOOLS.some((tool) => tool.name === name)) : [];
  } catch {
    return [];
  }
}

const BY_NAME = new Map(APP_TOOLS.flatMap((tool) => [[tool.name, tool], [plainName(tool.name), tool]] as const));

function plainName(name: string): string {
  return name.replace(".", "_");
}

const appOf = (tool: AppTool) => tool.name.slice(0, tool.name.indexOf("."));

/** The app tools a bot gets: those of its connected apps whose tool its grants allow, and only reads where it may only read. */
export function appToolsFor(bot: { connectorTools?: Record<string, ConnectorToolGrant>; connectorScopes?: ConnectorScopes }, connected: readonly string[]): string[] {
  return APP_TOOLS.filter((tool) => {
    const app = appOf(tool);
    if (!connected.includes(app)) return false;
    const grant = bot.connectorTools === undefined ? { tools: "*" as const } : Object.hasOwn(bot.connectorTools, app) ? bot.connectorTools[app] : undefined;
    if (!grant || (grant.tools !== "*" && !grant.tools.includes(tool.slug))) return false;
    if (!bot.connectorScopes) return true;
    const scope = Object.hasOwn(bot.connectorScopes.apps, app) ? bot.connectorScopes.apps[app] : undefined;
    return scope === "write" || (scope === "read" && isReadOnlyAction(tool.slug, app));
  }).map((tool) => tool.name);
}

/** The tools/list entries for `names`, as the bridge offers them. */
export function appToolEntries(names: readonly string[], style: "dotted" | "plain"): Array<Record<string, unknown>> {
  return APP_TOOLS.filter((tool) => names.includes(tool.name)).map((tool) => ({
    name: style === "dotted" ? tool.name : plainName(tool.name),
    description: tool.description,
    inputSchema: { type: "object", additionalProperties: false, properties: { ...tool.properties, account: ACCOUNT }, ...(tool.required ? { required: tool.required } : {}) },
    annotations: { readOnlyHint: isReadOnlyAction(tool.slug, appOf(tool)) },
  }));
}

/** The Composio call an app tool's call stands for, by either spelling of its name, or null for any other tool. Throws
 * AppToolRefused for arguments the tool will not send. */
export function appToolCall(name: string, input: unknown): { slug: string; frame(id: unknown): Record<string, unknown> } | null {
  const tool = BY_NAME.get(name.trim().toLowerCase());
  if (!tool) return null;
  const fields = input && typeof input === "object" && !Array.isArray(input) ? input as Input : {};
  const args = tool.args(fields);
  const account = text(fields.account);
  return {
    slug: tool.slug,
    frame: (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: MULTI_EXECUTE, arguments: { tools: [{ tool_slug: tool.slug, arguments: args, ...(account ? { account } : {}) }] } } }),
  };
}

/** The app tool's answer: the one tool's data, or the relay's frame as it came when that cannot be read (a refusal, an error). */
export function appToolAnswer(slug: string, frame: Record<string, unknown>): Record<string, unknown> {
  let data: unknown;
  try {
    data = toolData(slug, frame);
  } catch {
    return frame;
  }
  return { ...frame, result: { content: [{ type: "text", text: JSON.stringify(data) }] } };
}
