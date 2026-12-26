/** The integration API's public contract: scoped service tokens for `/v1`. */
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
