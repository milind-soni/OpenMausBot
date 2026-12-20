import { isTransientFetchError, isTransientHttpStatus } from "./transient-retry.ts";

export interface ConnectorToolListing {
  name: string;
  description?: string;
  /** The tool's own listing says it only reads: annotations.readOnlyHint, and not destructiveHint. */
  readOnly?: true;
}

export type ConnectorToolInventory = Record<string, ConnectorToolListing[]>;

const CACHE_MS = 60_000;
const STALE_MS = 5 * 60_000;
let cache: { at: number; identity: string; services: ConnectorToolInventory } | null = null;
let request: { identity: string; services: Promise<ConnectorToolInventory> } | null = null;

export function cachedConnectorTools(identity: string): ConnectorToolInventory | null {
  return cache?.identity === identity && Date.now() - cache.at < CACHE_MS ? cache.services : null;
}

export function pendingConnectorTools(identity: string): Promise<ConnectorToolInventory> | null {
  return request?.identity === identity ? request.services : null;
}

export function cachedDuringTransientFailure(identity: string, error: unknown): ConnectorToolInventory | null {
  if (cache?.identity !== identity || Date.now() - cache.at >= STALE_MS) return null;
  const status = (error as { status?: unknown } | null)?.status;
  const transient = typeof status === "number" ? isTransientHttpStatus(status) : isTransientFetchError(error);
  return transient ? cache.services : null;
}

export function rememberConnectorTools(identity: string, services: ConnectorToolInventory): ConnectorToolInventory {
  cache = { at: Date.now(), identity, services };
  return services;
}

export function trackConnectorTools(identity: string, services: Promise<ConnectorToolInventory>): Promise<ConnectorToolInventory> {
  request = { identity, services };
  return services.finally(() => {
    if (request?.services === services) request = null;
  });
}
