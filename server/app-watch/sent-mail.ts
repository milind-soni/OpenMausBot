// Which emails a bot's app call sent. Answer shapes follow Composio's documentation and are not yet checked live, so an
// answer of any other shape gives nothing.
import type { ConnectorCall } from "../../shared/outbound.ts";
import { addressIn } from "../connected-reads.ts";
import { parseMcpResponse } from "../connector-tools-list.ts";
import type { EmailDraftCardData } from "../../shared/email-draft.ts";
import type { MailApp, SentMail } from "./types.ts";

type Row = Record<string, unknown>;
export type DraftLookup = (draftId: string) => { to: string[]; cc?: string[]; subject: string; account?: string } | undefined;

const SENDS: Record<string, MailApp> = {
  GMAIL_SEND_EMAIL: "gmail", GMAIL_REPLY_TO_THREAD: "gmail", GMAIL_SEND_DRAFT: "gmail",
  OUTLOOK_SEND_EMAIL: "outlook", OUTLOOK_REPLY_EMAIL: "outlook",
};

const record = (value: unknown): Row | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The conversation and message ids of a mail answer or event. */
export function mailIds(data: unknown): { conversationId?: string; messageId?: string } {
  const bodies = [record(data), record(record(data)?.response_data)];
  const first = (...keys: string[]) => bodies.flatMap((body) => keys.map((key) => text(body?.[key]))).find((value) => value !== undefined);
  return { conversationId: first("threadId", "thread_id", "conversationId", "conversation_id"), messageId: first("message_id", "messageId", "id") };
}

const addressesIn = (...fields: unknown[]): string[] => [...new Set(fields.flat()
  .flatMap((value) => (typeof value === "string" ? value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/) : []))
  .map(addressIn).filter(Boolean))];

function answersTo(calls: readonly ConnectorCall[], bytes: Uint8Array, id: unknown): unknown[] {
  const result = record(parseMcpResponse(new TextDecoder().decode(bytes), id)?.result);
  const part = (Array.isArray(result?.content) ? result.content : []).map(record).find((one) => typeof one?.text === "string");
  const body = record(JSON.parse(String(part?.text)));
  const list = record(body?.data)?.results;
  if (!Array.isArray(list)) {
    return result?.isError !== true && body?.successful === true && !body.error && calls.length === 1 ? [body.data] : [];
  }
  const items = list.map(record);
  const succeeded = (item: Row | undefined) => {
    const response = record(item?.response);
    return response?.successful === true && !response.error && !item?.error;
  };
  // A batch that partly failed says so at the top too; an error there that no item explains covers them all.
  if (body?.error && items.every(succeeded)) return [];
  return calls.map((call, index) => {
    // `index` is the call's place in the batch, counted from 0.
    const item = items.find((one) => one?.index === index)
      ?? (items.length === calls.length && items[index]?.index === undefined ? items[index] : undefined);
    return String(item?.tool_slug).toUpperCase() === call.slug && succeeded(item) ? record(item?.response)?.data : undefined;
  });
}

/** The email that went out when the person pressed Send on a draft card; `data` is Gmail's answer. */
export const sentDraft = ({ to, cc, subject, account }: EmailDraftCardData, data: unknown): SentMail =>
  ({ app: "gmail", ...(account ? { account } : {}), to: addressesIn(to, cc), subject, ...mailIds(data) });

/** The emails `calls` sent, going by the relay's answer. Bcc is left out on purpose. Never throws. */
export function sentMailFrom(calls: readonly ConnectorCall[], bytes: Uint8Array, id: unknown, draft?: DraftLookup): SentMail[] {
  if (!calls.some((call) => Object.hasOwn(SENDS, call.slug))) return [];
  let answers: unknown[];
  try {
    answers = answersTo(calls, bytes, id);
  } catch {
    return [];
  }
  return calls.flatMap((call, index): SentMail[] => {
    if (!Object.hasOwn(SENDS, call.slug) || answers[index] === undefined) return [];
    const args = record(call.arguments) ?? {};
    const drafted = call.slug === "GMAIL_SEND_DRAFT" ? draft?.(String(args.draft_id)) : undefined;
    const ids = mailIds(answers[index]);
    const conversationId = ids.conversationId ?? (call.slug === "GMAIL_REPLY_TO_THREAD" ? text(args.thread_id) : undefined);
    const to = drafted ? addressesIn(drafted.to, drafted.cc) : addressesIn(args.recipient_email, args.to, args.to_email, args.extra_recipients, args.cc, args.cc_emails);
    if (!conversationId && !to.length) return [];
    const account = call.account ?? drafted?.account;
    return [{
      app: SENDS[call.slug]!,
      ...(account ? { account } : {}),
      to,
      subject: drafted?.subject ?? (typeof args.subject === "string" ? args.subject : ""),
      ...(conversationId ? { conversationId } : {}),
      ...(ids.messageId ? { messageId: ids.messageId } : {}),
    }];
  });
}
