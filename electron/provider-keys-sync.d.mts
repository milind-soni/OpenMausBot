export const PROVIDER_KEYS_SYNC_FILE: string;
export const SYNC_QUIET_MS: number;
export const SYNC_EVERY_MS: number;
export const SYNC_MIN_GAP_MS: number;

export function customSyncKey(kind: "openai-compat" | "claude-endpoint" | "codex-endpoint", url: string, displayName: string): string;
export function parseDigests(raw: unknown): Record<string, string> | null;
export function indexCustomInstances(body: unknown): Map<string, string>;

export interface ProviderKeysSyncPlan {
  pushKeys: string[];
  pushCustoms: string[];
  pullKeys: string[];
  pullCustoms: string[];
  confirmed: Record<string, string>;
}

export function planProviderKeySync(input: {
  localDigests: Record<string, string>;
  cloudDigests: Record<string, string> | null;
  cloudHeldKeys?: string[];
  cloudCustomKeys?: string[];
  baseline?: Record<string, string>;
}): ProviderKeysSyncPlan;

export interface ProviderKeysSync {
  syncNow(force?: boolean): Promise<{ synced: boolean; pushed?: string[]; pulled?: string[]; reason?: string }>;
  kick(): void;
  switched(): void;
  close(): void;
}

export function createProviderKeysSync(deps: Record<string, unknown>): ProviderKeysSync;
