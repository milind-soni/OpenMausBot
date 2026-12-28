import type { EmailHeader, MailWatchSession } from "../connected-reads.ts";
import type { ServerLineKey } from "../server-lines.ts";

export type MailApp = "gmail" | "outlook";

export interface SentMail {
  app: MailApp;
  account?: string;
  conversationId?: string;
  messageId?: string;
  to: string[];
  subject: string;
}

/** An email a bot sent whose account is not known yet. `own`: it went out from the owner's own chat. */
export interface Pending { id: string; botId: string; threadId: string; at: number; own: boolean; mail: SentMail }

export const FOLLOW_MS = 30 * 24 * 60 * 60_000;
export const MAX_FOLLOWED_PER_ACCOUNT = 200;
export const MAX_SEEN = 2000;
export const MAX_BOT_SENT = 1000;

/** Something that happened in any app. `subjectId`: the conversation, pull request or payment it is about. `bulk`
 *  (sent to many) and `automatic` (an autoresponder's answer) are absent when the event does not say. */
export interface Happening { eventId: string; app: string; accountId: string; itemId: string; subjectId: string; from: string; title: string; preview: string; at: number; bulk?: boolean; automatic?: boolean }
export interface Watch { id: string; botId: string; threadId: string; app: string; accountId: string; state: "offered" | "on" | "stopped"; rules: string[]; startedAt?: number }
export interface Followed { id: string; botId: string; threadId: string; app: string; accountId: string; subjectId?: string; to: string[]; title: string; startedAt: number; answeredAt?: number; followUpAt?: number; closed?: true }
export type Listener = { watch: Watch } | { followed: Followed };

/** Something a bot was told of and has not settled. `since`: when it came to this stage. `failedAt`: the first read of it
 *  that failed. `tries`: calls about it that got no answer. `busy`: it came after the day's last decision. */
export interface Item { happening: Happening; stage: "waiting" | "held" | "roundup"; since: number; due?: number; tries?: number; failedAt?: number; busy?: true }
/** How far the hourly check of one account got. `began`: nothing older is read. `good`: when the last whole check started, or 0 while the
 *  setting was off: it then starts afresh.
 *  `page`: a check with more than one read takes, and where its next read ends. */
export interface Check { app: string; accountId: string; began: number; good: number; page?: { until: number; startedAt: number } }
/** What a message settles once it is in the chat: items by `seenKey`, conversations by id. */
export interface Settles { items: string[]; answered: string[]; offered: string[] }
/** A message on its way to a chat, and the alert after it. `id` is also on the message, so after a stop in between it is not posted twice. */
export interface Sending extends Settles { id: string; botId: string; threadId: string; title: string; urgent: boolean }

/** The reads of one connected account. */
export type AppReads = MailWatchSession;
/** `mine`: written by the person, or by a bot for them. */
export interface Said { happening: Happening; mine: boolean }

/** What the reads of several conversations of one account share: one list since `since`, the earliest any of them needs. */
export interface Round { since: number; lists: Map<string, Promise<{ emails: EmailHeader[]; more: boolean }>> }

/** All the base knows about one app. */
export interface WatchedApp {
  apps: readonly string[];
  /** Every tool of the app the reads call: a bot that lacks one watches nothing there. */
  tools(app: string): readonly string[];
  /** The events to listen to, or none: then only the hourly check covers it. */
  events(app: string): { event: string; config: Record<string, unknown> }[];
  happening(event: { id: string; receivedAt: number; data: Record<string, unknown> }, app: string, accountId: string): Happening | null;
  /** Never told, decided without AI. `own`: the person's own addresses or logins in this app. `followed`: it belongs
   *  to a conversation a bot follows. */
  neverNews(happening: Happening, own: readonly string[], followed?: boolean): boolean;
  /** Whether this answers `followed`, one saved without a conversation id. */
  answers?(happening: Happening, followed: Followed): boolean;
  /** What is told at once, in a roundup and never, for the decide prompt. */
  matters: { now: string; roundup: string; never: string };
  /** Words in a bot's name or job that show it is there for this app. */
  words: readonly string[];
  name(app: string): string;
  /** The name a line to the person gives whoever `Happening.from` is. */
  who(from: string): string;
  /** The line for something no message could be written about, with `{who}` and, when `titled`, `{title}`. */
  line(answered: boolean, titled: boolean): ServerLineKey;
  /** The person's own addresses or logins, lower case. */
  own(reads: AppReads, app: string): Promise<string[]>;
  /** The whole item as text, and what the event may not have said about it. Null when it is gone. */
  read(reads: AppReads, happening: Happening): Promise<{ body: string; bulk?: boolean; automatic?: boolean } | null>;
  /** What was written in a conversation since `since`, and perhaps before, without drafts and the person's own automatic
   *  answers. `whole`: nothing since then is missing. */
  conversation(reads: AppReads, about: Pick<Happening, "app" | "accountId" | "subjectId">, since: number, own: readonly string[], round?: Round): Promise<{ said: Said[]; whole: boolean }>;
  /** What happened between two times, the newest `limit`; `more` when there was more. */
  since(reads: AppReads, app: string, accountId: string, since: number, limit: number, until?: number): Promise<{ happenings: Happening[]; more: boolean }>;
}
