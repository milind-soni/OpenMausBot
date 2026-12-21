/** The integration API's public contract: scoped service tokens for `/v1`. */
import type { BotApiAttachment } from "./bot-api.ts";
import type { RoutineRunStatus, RoutineSchedule, RoutineTarget } from "./routines.ts";
import type { WireMessage } from "./wire.ts";

export const INTEGRATION_API_PREFIX = "/v1";
export const INTEGRATION_TOKEN_PREFIX = "omb_int_";
export const INTEGRATION_ACTIONS = ["send", "read", "routines", "approvals"] as const;
export type IntegrationAction = (typeof INTEGRATION_ACTIONS)[number];
export const INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT = 60;
export const INTEGRATION_TOKEN_MAX_RATE_LIMIT = 1_000;
export const INTEGRATION_TOKEN_MAX_EXPIRY_DAYS = 3_650;
export const INTEGRATION_TOKEN_MAX_BOTS = 100;

export interface IntegrationTokenSummary {
  id: string;
  name: string;
  prefix: string;
  botIds: string[];
  actions: IntegrationAction[];
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  rateLimitPerMinute: number;
  useCount: number;
  lastUsedAt?: number;
}

export interface IntegrationAuditEntry {
  id: string;
  tokenId: string;
  at: number;
  method: string;
  path: string;
  botId?: string;
  action?: IntegrationAction;
  statusCode: number;
  outcome: "accepted" | "rejected";
  reason?: string;
}

export type IntegrationMessageReply =
  | { threadId: string; status: "completed"; reply: string; attachments?: BotApiAttachment[] }
  | { threadId: string; status: "working" | "needs_approval" };

export interface IntegrationTranscriptPage {
  threadId: string;
  messages: WireMessage[];
  hasMore: boolean;
  nextBefore: string | null;
  activeLeafId: string | null;
}

export interface IntegrationApproval {
  id: string;
  threadId: string;
  requestId: string;
  kind: "approval" | "question";
  title: string;
  subtitle: string;
  options: string[];
  tool?: string;
  createdAt: number;
}

export interface IntegrationRoutine {
  id: string;
  name: string;
  prompt: string;
  target: RoutineTarget;
  botId: string;
  botIds?: string[];
  schedule: RoutineSchedule;
  enabled: boolean;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface IntegrationRoutineRun {
  id: string;
  routineId: string;
  routineName: string;
  botId: string;
  status: RoutineRunStatus;
  scheduledFor: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  error?: string;
  attention?: string;
  threadId?: string;
  resultsThreadId?: string;
}
