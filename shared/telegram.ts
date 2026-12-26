export type TelegramIssue = "token" | "webhook" | "conflict" | "network" | "blocked" | "storage" | "expired" | "code" | "unavailable" | "delivery";

export interface TelegramStatus {
  state: "off" | "pairing" | "connected" | "unavailable" | "join";
  team?: boolean;
  manager?: boolean;
  canHear?: boolean;
  canSpeak?: boolean;
  spoken?: boolean;
  groupBots?: { id: string; name: string }[];
  groups?: { key: string; title: string; topic?: number; botId: string; threadId?: string }[];
  groupCommand?: string;
  groupExpiresAt?: number;
  issue?: TelegramIssue;
  username?: string;
  /** One-time link to request a code in the linking person's private chat. */
  startUrl?: string;
  expiresAt?: number;
  account?: string;
  botId?: string;
  threadId?: string;
  working?: boolean;
}
