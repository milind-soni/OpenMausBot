import { api } from "@/state/store";
import { asAdmin } from "@/lib/admin-scope";
import { readCachedInventory, writeCachedInventory } from "@/lib/connected-apps-cache";
import type { ConnectorStatus } from "@/lib/connector-status";

// The connected-apps inventory and its 30 s memory cache. Its own module so the sidebar, the usage meter and a bot's apps
// can ask for it without loading the Apps panel.

let cachedConnectorStatus: Record<string, ConnectorStatus> | null = null;
let cachedConnectorStatusAt = 0;
let cachedConnectorStatusAuthoritative = true;
let connectorStatusRequest: Promise<ConnectorInventory> | null = null;
const CONNECTOR_STATUS_CACHE_MS = 30_000;
let ownAppsHere = false;

/** On a Team Cloud, whether an app connected from here can be the signed-in person's own instead of the team's. */
export function ownAppsPossible(): boolean {
  return ownAppsHere;
}

export interface ConnectorInventory {
  services: Record<string, ConnectorStatus>;
  /** false when the server could not read the credential store: nothing may be cleared on the strength of it. */
  authoritative: boolean;
  /** This session may not see the connected apps: its role, not the credential store. */
  refused?: true;
}

const REFUSED_INVENTORY: ConnectorInventory = { services: {}, authoritative: true, refused: true };

function unavailableInventory(fallback: Record<string, ConnectorStatus> = {}): ConnectorInventory {
  cachedConnectorStatusAuthoritative = false;
  return { services: cachedConnectorStatus ?? readCachedInventory()?.services ?? fallback, authoritative: false };
}

const readers = new Set<() => void>();

/** Calls back each time the whole list was read, whoever asked for it. */
export function onConnectedAppsRead(reader: () => void): () => void {
  readers.add(reader);
  return () => { readers.delete(reader); };
}

export function preloadConnectedApps(force = false, background = false): Promise<ConnectorInventory> { // background: src/state/api.ts
  if (!force && cachedConnectorStatus !== null && Date.now() - cachedConnectorStatusAt < CONNECTOR_STATUS_CACHE_MS) {
    return Promise.resolve({
      services: cachedConnectorStatus,
      authoritative: cachedConnectorStatusAuthoritative,
    });
  }
  if (connectorStatusRequest) return connectorStatusRequest;
  type ConnectedAnswer = { services?: Record<string, ConnectorStatus>; credentialStore?: string; inventoryComplete?: boolean; ownApps?: boolean };
  connectorStatusRequest = asAdmin<ConnectedAnswer | null>("/api/connectors/connected", () => api("/api/connectors/connected", force || background ? { ...(force ? { headers: { "cache-control": "no-cache" } } : {}), ...(background ? { background: true } : {}) } : undefined), null)
    .then((response): ConnectorInventory => {
      if (!response) return REFUSED_INVENTORY;
      ownAppsHere = response.ownApps === true;
      const services: Record<string, ConnectorStatus> = response.services ?? {};
      if (response.credentialStore === "unavailable" || response.inventoryComplete === false) {
        return unavailableInventory(services);
      }
      cachedConnectorStatus = services;
      cachedConnectorStatusAt = Date.now();
      cachedConnectorStatusAuthoritative = true;
      writeCachedInventory(services, Date.now());
      for (const reader of readers) reader();
      return { services, authoritative: true };
    })
    .catch(() => unavailableInventory())
    .finally(() => {
      connectorStatusRequest = null;
    });
  return connectorStatusRequest;
}

/** The next read asks the server afresh: the Composio key changed, so the list held here is another account's. */
export function forgetConnectedApps(): void {
  cachedConnectorStatus = null;
  cachedConnectorStatusAt = 0;
  connectorStatusRequest = null;
}

/** What the Apps panel starts from: the last answer this page holds, if any. */
export function connectorStatusMemory(): { services: Record<string, ConnectorStatus>; authoritative: boolean } | null {
  return cachedConnectorStatus === null ? null : { services: cachedConnectorStatus, authoritative: cachedConnectorStatusAuthoritative };
}

/** What the Apps panel shows, with what it read of single apps. The list as a whole stays as old as its last full read. */
export function rememberConnectorStatus(services: Record<string, ConnectorStatus>, authoritative: boolean): void {
  cachedConnectorStatus = services;
  cachedConnectorStatusAuthoritative = authoritative;
}
