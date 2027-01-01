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
export const MAX_CARDS = 100;
export const MAX_NOT_USEFUL = 20;

/** Something that happened in any app. `subjectId`: the conversation, pull request or payment it is about. `bulk`
 *  (sent to many), `automatic` (an autoresponder's answer) and `sent` (by the person's own account) are absent when the
 *  event does not say. */
export interface Happening { eventId: string; app: string; accountId: string; itemId: string; subjectId: string; from: string; title: string; preview: string; at: number; bulk?: boolean; automatic?: boolean; sent?: boolean }
/** `notUseful`: what the person was told of and did not want, in the other side's own words. `lost`: its account or the
 *  bot's rights to it are gone, which the person was told; it goes on by itself once they are back. `address`: the account's
 *  own, once read. An account that is connected again has another id, and is known by it. */
export interface Watch { id: string; botId: string; threadId: string; app: string; accountId: string; address?: string; state: "on" | "stopped"; rules: string[]; notUseful?: { from: string; title: string }[]; startedAt?: number; lost?: true }
/** `itemId`: the bot's own newest message in it. */
export interface Followed { id: string; botId: string; threadId: string; app: string; accountId: string; address?: string; subjectId?: string; itemId?: string; to: string[]; title: string; startedAt: number; answeredAt?: number; followUpAt?: number; closed?: true }
export type Listener = { watch: Watch } | { followed: Followed };

/** Something a bot was told of and has not settled. `since`: when it came to this stage. `failedAt`: the first read of it
 *  that failed. `tries`: calls about it that got no answer. `busy`: it came after the day's last decision. */
export interface Item { happening: Happening; stage: "waiting" | "held" | "roundup"; since: number; due?: number; tries?: number; failedAt?: number; busy?: true }
/** How far the hourly check of one account got. `began`: nothing older is read. `good`: when the last whole check started, or 0 while the
 *  setting was off: it then starts afresh.
 *  `page`: a check with more than one read takes, and where its next read ends. `left`: the oldest news that nobody took, since the bot that watches
 *  may not work or the inbox check still holds it, or that was given back: the check goes on from there, once that bot may work.
 *  `was`: where it was when the setting went off, for the bot's next home. `came`: it came with a move, and has not been here yet. */
export interface Check { app: string; accountId: string; began: number; good: number; left?: number; page?: { until: number; startedAt: number }; was?: Pick<Check, "began" | "good">; came?: true }
/** What a message settles once it is in the chat: items by `seenKey`, conversations by id. */
export interface Settles { items: string[]; answered: string[]; offered: string[] }
/** A message on its way to a chat, and the alert after it. `id` is also on the message, so after a stop in between it is not posted twice. */
export interface Sending extends Settles { id: string; botId: string; threadId: string; title: string; urgent: boolean }

/** Who a prepared answer goes to, as addresses or logins. `replyTo`: where the other side asked for answers, when that is not the sender. */
export interface People { to: string[]; cc: string[]; replyTo?: string }
/** An answer on its way out, from one account into one conversation. `title`: what the conversation is about. `timezone`: the person's. */
export interface Outgoing extends People { app: string; accountId: string; subjectId: string; title: string; text: string; timezone: string }
/** How an app sends what a bot prepared. */
export interface Sender {
  /** The one tool it calls, which the bot must be allowed to use. */
  tool: string;
  /** Who an answer to this item goes to, read from the item as it is now. Null when it is gone or its people cannot be told. */
  people(reads: AppReads, itemId: string, own: readonly string[]): Promise<People | null>;
  /** The same for a follow-up to what a bot sent to `to`. */
  again(to: readonly string[], own: readonly string[]): People | null;
  /** Everything the other side, or the person's account, sent in the conversation since `since`, automatic answers too, but
   *  no drafts. `mine`: from the person's account. `whole`: nothing since then is missing. */
  delivered(reads: AppReads, subjectId: string, since: number, own: readonly string[]): Promise<{ list: { id: string; at: number; mine: boolean }[]; whole: boolean }>;
  /** The call that sends the answer as plain text. */
  args(out: Outgoing): Record<string, unknown>;
  /** What was sent, by the app's own answer. */
  sent(out: Outgoing, answer: unknown): SentMail;
  /** Whether the app's own error is surely one from before anything went out. */
  refused(error: unknown): boolean;
  /** The line when nobody knows whether it went out. */
  unknown: ServerLineKey;
  /** The line that says what the app adds to the answer. */
  adds: ServerLineKey;
}

/** One of the server's lines under what a card shows. */
export interface Note { key: ServerLineKey; params?: Record<string, string> }
/** One thing on a card. `threadId`: the chat its conversation belongs to, which may be another than the card's. `itemId`: what
 *  `reply` answers; without one it is a follow-up to `ownId`, the bot's own message. Send works only while that is the last
 *  message of `subjectId`, whoever wrote a newer one, since the app adds the last one to what goes out. `at`: its time.
 *  `who` and `title` may be shown; `from`, `about` and `body` are the other side's own words. `out`: Send is offered, to
 *  these people. `claim`: a Send is under way; from "calling" on it may have gone out. `done`: nothing more can be pressed. */
export interface CardRow {
  threadId: string; app: string; accountId: string; followId?: string; itemId?: string; ownId?: string; subjectId?: string; at: number; who: string; title: string; from: string; about: string; body: string;
  reply?: string; out?: People & { from: string }; claim?: "looking" | "calling"; note?: Note; done?: true;
}
/** A message with buttons, kept until it is settled. `id` is on the message too, as `watchCard`. Its own words are `title`
 *  and `text`, or `line` when there are none of the bot's; neither: it lists conversations nobody answered. */
export interface Card { id: string; botId: string; threadId: string; postedAt: number; language?: string; title?: string; text?: string; line?: Note; rows: CardRow[] }

/** A bot's offer to watch, with the accounts it named then; `note`: why its last press started nothing. Kept as long as
 *  the bot, since a bot offers an app by itself only once. */
export interface Offer { id: string; botId: string; threadId: string; accounts: { app: string; accountId: string; name: string; note?: Note }[]; closed?: true }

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
  /** The service's own event for each new item, also where it is not listened to. */
  newItem(app: string): string;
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
  /** Null while the app has no safe way to send an answer: then no message offers it. */
  sender(app: string): Sender | null;
  /** How a bot leaves a changed answer for the person to send, for its prompt. */
  redraft(app: string): string;
  /** The person's own addresses or logins, lower case, the account's main one first: the others only say who gets
   *  something, not who wrote it. `whole`: there are no others. */
  own(reads: AppReads, app: string): Promise<{ own: string[]; whole: boolean }>;
  /** Whether what goes to this address or login goes to the person, one of `own`. It does not tell who wrote something. */
  mine(who: string, own: readonly string[]): boolean;
  /** The whole item as text, and what the event may not have said about it. Null when it is gone. */
  read(reads: AppReads, item: Pick<Happening, "app" | "itemId">): Promise<{ body: string; bulk?: boolean; automatic?: boolean; sent?: boolean } | null>;
  /** What was written in a conversation since `since`, and perhaps before, without drafts and the person's own automatic
   *  answers. `whole`: nothing since then is missing. */
  conversation(reads: AppReads, about: Pick<Happening, "app" | "accountId" | "subjectId">, since: number, own: readonly string[], round?: Round): Promise<{ said: Said[]; whole: boolean }>;
  /** What happened between two times, the newest `limit`; `more` when there was more. */
  since(reads: AppReads, app: string, accountId: string, since: number, limit: number, until?: number): Promise<{ happenings: Happening[]; more: boolean }>;
}
