/** The Admin's word on a Cloud whose plan sleeps when idle (the session's `cloud.power`). */
export interface CloudPower { state: "awake" | "asleep" | "waking"; since: number; sleeps: true }
export declare const CLOUD_POWER_HEADER: string;
export declare const BACKGROUND_HEADERS: Readonly<Record<string, string>>;
export declare const ASLEEP_HOLD_MS: number;
export declare const SIGNED_IN_MS: number;
export declare const WAKING_SIGNED_IN_MS: number;
export declare const WAKING_SHOWN_AFTER_MS: number;
export declare const CONFIRM_FRESH_MS: number;
export declare const CONFIRM_READ_MS: number;
export declare const CONFIRM_RETRY_MS: number;
/** The Admin session as the gate reads it: when it was last verified, and a read again. */
export interface CloudSessionRead { verifiedAt(): number | null | undefined; refresh(): Promise<unknown> | unknown; failingUntil?(): number }
export declare function asleepResponse(): Response;
export declare function unconfirmedResponse(): Response;
export declare function knownAwake(options: { word: () => CloudPower | null; read?: CloudSessionRead | null; proved?: boolean; now?: () => number; freshMs?: number }): boolean;
export declare function confirmedAwake(options: {
  word: () => CloudPower | null;
  read?: CloudSessionRead | null;
  proved?: boolean;
  now?: () => number;
  freshMs?: number;
  readMs?: number;
  setTimer?: (work: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): Promise<boolean>;
export declare class CloudAsleepError extends Error {}
export declare function asleepAnswer(response: { status: number; headers?: { get(name: string): string | null } } | null | undefined): boolean;
export interface CloudPowerGate {
  /** Background work must not call My Cloud now. */
  asleep(): boolean;
  /** The Admin's word may have changed: work waiting for My Cloud resumes when it is awake. */
  changed(): void;
  awaiting(): boolean;
  signal(): AbortSignal;
  hold(): void;
  woke(): void;
  wait(signal?: AbortSignal): Promise<void>;
  /** The session this gate reads, if any. */
  read: CloudSessionRead | null;
  /** My Cloud answered a call (not "going to sleep"). */
  answered(): void;
  /** A call to My Cloud is open: proof it is awake until the returned end is called. */
  opened(): () => void;
  /** Known awake this moment, with nothing read. */
  vouched(): boolean;
  /** Background work may call My Cloud now: not held, and awake on a fresh word. */
  awakeNow(): Promise<boolean>;
  /** Resolves once `awakeNow` would, or `signal` aborts. */
  waitAwake(signal?: AbortSignal): Promise<void>;
}
export declare function createCloudPowerGate(options?: {
  power?: () => CloudPower | null;
  wanted?: () => boolean;
  now?: () => number;
  holdMs?: number;
  setTimer?: (work: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  read?: CloudSessionRead | null;
}): CloudPowerGate;
export declare function openSleepingCloud(options: {
  power: CloudPower | null;
  wake: () => Promise<unknown>;
  signedIn: (timeoutMs: number) => Promise<boolean>;
  waking?: (on: boolean) => void;
  setTimer?: (work: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): Promise<boolean>;
