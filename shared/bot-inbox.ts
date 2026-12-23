/** A bot's durable inbox: messages another agent leaves while no conversation is open wait here without starting a
 * model turn. `address` is this workspace's stable local handle; Reason Network addressing is not defined in this app. */
export const BOT_INBOX_KEY_PLACEHOLDER = "YOUR_INBOX_KEY";
export const BOT_INBOX_MAX_MESSAGE_CHARS = 20_000;
export const BOT_INBOX_MAX_REPLY_CHARS = 20_000;
export const BOT_INBOX_MAX_SENDERS = 200;
export const BOT_INBOX_MAX_ENTRIES = 1_000;
/** Messages one bot's inbox takes in a minute. */
export const BOT_INBOX_RATE_LIMIT = 60;
/** What a sender may name its own delivery, so a retry after a lost answer repeats one message: letters, digits, `_` and `-`. */
export const BOT_INBOX_ID_PATTERN = /^[\w-]{1,128}$/;

export type BotInboxEntryStatus = "unread" | "read" | "replied" | "done";

export interface BotInboxReply {
  text: string;
  at: number;
  by: "bot" | "owner";
}

export interface BotInboxEntry {
  id: string;
  seq: number;
  sender: string;
  text: string;
  at: number;
  status: BotInboxEntryStatus;
  reply?: BotInboxReply;
}

export interface BotInboxView {
  enabled: boolean;
  address: string;
  url: string;
  allowSenders: string[];
  notify: boolean;
  automationId?: string;
  canManage: boolean;
  unread: number;
  entries: BotInboxEntry[];
  /** Only on the answer that enabled or rotated the key. */
  key?: string;
}

/** The stable local handle for a bot's inbox, independent of any conversation or engine session. */
export function botInboxAddress(botId: string): string {
  return `inbox:${botId}`;
}

/** The local ingress endpoint on the webhook receiver, which already carries `/hooks/*` on a Cloud and a self-hosted edge. */
export function botInboxEndpoint(hooksBaseUrl: string, botId: string): string {
  return `${hooksBaseUrl.replace(/\/+$/, "")}/hooks/bot-inbox/${encodeURIComponent(botId)}/messages`;
}

/** Runs as pasted in a POSIX shell: the key sits in double quotes, the JSON body in single quotes. */
export function botInboxCurl(endpoint: string, key: string = BOT_INBOX_KEY_PLACEHOLDER): string {
  return [
    `curl -X POST "${endpoint}" \\`,
    `  -H "Authorization: Bearer ${key}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"sender":"advisor","message":"Check the draft when you can."}'`,
  ].join("\n");
}
