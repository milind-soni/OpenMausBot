export type MailApp = "gmail" | "outlook";

export interface SentMail {
  app: MailApp;
  account?: string;
  conversationId?: string;
  messageId?: string;
  to: string[];
  subject: string;
}

export const FOLLOW_MS = 30 * 24 * 60 * 60_000;
export const MAX_FOLLOWED_PER_ACCOUNT = 200;
export const MAX_SEEN = 2000;

/** Something that happened in any app. `subjectId`: the conversation, pull request or payment it is about. `bulk`
 *  (sent to many) and `automatic` (an autoresponder's answer) are absent when the event does not say. */
export interface Happening { eventId: string; app: string; accountId: string; itemId: string; subjectId: string; from: string; title: string; preview: string; at: number; bulk?: boolean; automatic?: boolean }
export interface Watch { id: string; botId: string; threadId: string; app: string; accountId: string; state: "offered" | "on" | "stopped"; rules: string[]; startedAt?: number }
export interface Followed { id: string; botId: string; threadId: string; app: string; accountId: string; subjectId?: string; to: string[]; title: string; startedAt: number; answeredAt?: number; followUpAt?: number; closed?: true }
export type Listener = { watch: Watch } | { followed: Followed };

/** All the base knows about one app. */
export interface WatchedApp {
  apps: readonly string[];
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
}
