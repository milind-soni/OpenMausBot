export interface ManagedComposioCredentials {
  composioBrokerToken?: string;
  composioInstallationId?: string;
  [key: string]: unknown;
}

export interface ManagedComposioAccess { url: string; token: string }

export declare const DEFAULT_MANAGED_COMPOSIO_BROKER_URL: string;
export declare function managedComposioBrokerOff(environment?: Record<string, string | undefined>): boolean;
export declare function ownComposioKey(credentials: ManagedComposioCredentials | null | undefined, environment?: Record<string, string | undefined>): boolean;
export declare function managedComposioBrokerUrl(configured: string | undefined, shipped: boolean): string;
export declare function normalizeManagedComposioBrokerUrl(value: unknown): string;
/** Whether a token `issuedBy` one address may go to `current`: the same address, or another address of the same service. */
export declare function sameManagedComposioBroker(issuedBy: unknown, current: unknown): boolean;
export declare function managedComposioAccess(
  brokerUrl: string,
  credentials: ManagedComposioCredentials | null | undefined,
): ManagedComposioAccess | null;
/** The server's environment: the service's URL whenever there is one (the Grok Bot link needs no installation), and the
 * installation's token only when it holds one, without which connected apps stay off. */
export declare function managedComposioChildEnvironment(
  brokerUrl: string,
  credentials: ManagedComposioCredentials | null | undefined,
  environment: Record<string, string | undefined>,
): Record<string, string | undefined>;
/** Checks a held token with /v1/me and registers a new installation only when there is none or the service refused it
 * (401); any other failure keeps the token. Never throws: a failure is logged and `credentials` comes back as it is. */
export declare function ensureManagedComposioCredentials<T extends ManagedComposioCredentials>(options: {
  brokerUrl: string;
  credentials: T;
  fetchImpl?: typeof fetch;
  saveCredentials: (credentials: T) => Promise<void> | void;
  log?: (line: string) => void;
  /** A registration that failed: the service's status and Retry-After in seconds, neither when nothing answered. */
  onFailure?: (error: Error & { status?: number; retryAfter?: number }) => void;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
  existingCredentialTimeoutMs?: number;
  registrationTimeoutMs?: number;
}): Promise<T>;
/** The desktop app's check-in: nothing is sent while the person's own Composio project key is saved. A registration that
 * failed for a passing reason is tried again, one at a time, less and less often and never before the service's Retry-After. */
export declare function createManagedComposioRegistration<T extends ManagedComposioCredentials>(options: {
  brokerUrl: () => string;
  readCredentials: () => T;
  updateCredentials: (derive: (credentials: T) => T) => Promise<unknown>;
  /** The held token or `trying` may have changed. */
  changed: () => void;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}): {
  /** Checks in now. Settles with this attempt; never rejects. */
  start(): Promise<void>;
  /** Someone is waiting or the network may be back: a registration that is to be tried again goes sooner. */
  retryNow(): void;
  /** The local server's word that a turn or the Apps page wants connected apps while it has none; false for any other message. */
  receive(message: unknown): boolean;
  /** True from `start` until the installation is registered, or will not be tried again. */
  trying(): boolean;
};
