export type TelegramIssue = "token" | "webhook" | "conflict" | "network" | "blocked" | "storage" | "expired" | "code" | "unavailable" | "delivery";

export interface TelegramStatus {
  state: "off" | "pairing" | "connected" | "unavailable";
  issue?: TelegramIssue;
  username?: string;
  /** One-time link to request a code in the owner's private chat. */
  startUrl?: string;
  expiresAt?: number;
  account?: string;
  botId?: string;
  threadId?: string;
  working?: boolean;
}
