// Types for companion-account-service.mjs as the headless server uses it
// (server/tunnel.ts). Keep in step with the implementation.
import type { ControlPlaneClient } from "./control-plane-client.mjs";

export declare const DEFAULT_COMPANION_CONTROL_PLANE_URL: string;
export declare const COMPANION_CLIENT_INSTANCE_FIELD: string;
export declare const COMPANION_ACCOUNT_TOKEN_FIELD: string;
export declare const COMPANION_ACCOUNT_USER_ID_FIELD: string;
export declare const COMPANION_ACCOUNT_EMAIL_FIELD: string;
export declare const COMPANION_INSTALLATION_ID_FIELD: string;
export declare const COMPANION_INSTALLATION_CREDENTIAL_FIELD: string;
export declare const COMPANION_INSTALLATION_EXPIRY_FIELD: string;
export declare const COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD: string;
export declare const COMPANION_ENDPOINT_PAUSED_FIELD: string;
export declare const COMPANION_TUNNEL_RETIRED_FIELD: string;
export declare const COMPANION_TUNNEL_WAITING_FIELD: string;
export declare const PHONE_UNUSED_RELEASE_MS: number;

export type CredentialDocument = Record<string, unknown>;

export declare function resolveCompanionControlPlaneURL(options?: {
  isPackaged?: boolean;
  environment?: NodeJS.ProcessEnv;
}): string;
export declare function companionAccountCleanupPending(credentials: CredentialDocument): boolean;
export declare function companionTunnelRetired(credentials: CredentialDocument): boolean;
/** true while a pairing window is open or a paired device was seen in the
 * last 30 days (or is connected, or has no known last-seen time); "unused"
 * when devices are paired but none was seen for 30 days; false only for a
 * cleanly read empty device list; null when that cannot be told. */
export declare function managedEndpointNeed(state: unknown, now?: number): boolean | "unused" | null;
export declare function friendlyCompanionAccountError(error: unknown): string;

export interface CompanionAccountState {
  available: boolean;
  status: string;
  email?: string;
  endpoint?: string;
  message?: string;
  /** When the refusal in `message` ends (ms since the epoch); both are gone once it has passed. */
  retryAt?: number;
  /** The address was given back after 30 days with no paired phone seen; prepare() brings it back. */
  paused?: true;
  /** The secure address was ended for old phone apps: a phone that has not used the encrypted connection must be
   * updated and paired again. */
  tunnelRetired?: true;
  /** What failed, as one fixed word for the renderer's diagnosis: never a message or a control-plane code. */
  problem?: "unconfigured" | "unreachable" | "sign_in" | "busy" | "limit" | "update" | "address" | "failed";
}

export interface CompanionAccountService {
  state(): Promise<CompanionAccountState>;
  requestCode(email: string): Promise<CompanionAccountState>;
  verifyCode(email: string, code: string): Promise<CompanionAccountState>;
  retry(): Promise<CompanionAccountState>;
  /** On demand: create or repair the address because a person is pairing. */
  prepare(): Promise<CompanionAccountState>;
  /** Before the connector dials a stored address: asks whether it still exists (null when nothing changed). */
  checkStoredAddress(): Promise<CompanionAccountState | null>;
  /** The managed connector's status as it changes: verify failures check the address with the control plane. */
  connectorChanged(status: { status: string } | null | undefined): void;
  signOut(): Promise<CompanionAccountState>;
  restore(): Promise<CompanionAccountState>;
  /** Cancels background recovery timers (autoRecover only). */
  dispose(): void;
}

export declare function createCompanionAccountService(options: {
  client: ControlPlaneClient | null;
  readCredentials: () => CredentialDocument;
  updateCredentials: (
    derive: (current: CredentialDocument) => CredentialDocument,
    afterPersist?: (next: CredentialDocument) => Promise<void> | void,
  ) => Promise<unknown>;
  /** `kind`: a self-hosted server says `server` on registration and when it asks for its address. */
  identity: { name: string; platform: string; appVersion?: string; kind?: "desktop" | "server" };
  newClientInstanceId: () => string;
  activatePersistedEndpoint?: () => Promise<{ status: string; ready: boolean }>;
  stopManagedEndpoint?: () => Promise<void>;
  managedConnectionState?: () => { status: string; ready: boolean };
  companionIsOn?: () => boolean;
  now?: () => number;
  healthCacheMs?: number;
  autoRecover?: boolean;
  setTimer?: (callback: () => void, milliseconds: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
  autoRetryBaseMs?: number;
  autoRetryMaxMs?: number;
  endpointCheckIntervalMs?: number;
  firstEndpointCheckMs?: number;
  /** Hold the address only while something needs it (the desktop app). */
  onDemand?: boolean;
  managedEndpointNeeded?: () => Promise<boolean | "unused" | null>;
  /** MausBot Relay: `capable` lets a "no" from managedEndpointNeeded hold even right after sign-in. */
  relay?: { capable: () => boolean; legacyDevices: () => Promise<number | null> };
  releaseGraceMs?: number;
  releaseJitterMs?: number;
  /** The first wait between two out-of-turn checks of an address that does not answer (then 3x, then 12x). */
  forcedCheckIntervalMs?: number;
  /** A new installation credential was stored. */
  installationChanged?: () => void;
  /** One line per failed setup step: code, HTTP status, request id, retry delay. */
  log?: (line: string) => void;
}): CompanionAccountService;
