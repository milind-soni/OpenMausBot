import type { CloudCopyPreview, CloudCopyState, CloudCopyView, CloudMoveCheck, CloudSendOutcome, CloudSendSnapshot } from "./cloud-send.mjs";

export declare const NAMED_MAX: number;
/** How long a no (or no answer) from My Cloud about knowing a copy stands before it is asked again. */
export declare const KNOWS_AGAIN_MS: number;

export interface CloudCopyKept {
  v: 1;
  /** Per account: the person's answer to the offer. */
  asked: Record<string, "copy" | "no">;
  started: { account: string; at: number } | null;
  last: null | ({ account: string; seen?: true } & NonNullable<CloudCopyState["last"]>);
}
export function parseCopyState(value: unknown): CloudCopyKept;
/** What a copy would bring now: what My Cloud is not known to hold yet, without what is switched off under "Also on My Cloud" or was removed there. */
export function countCopy(items: unknown, conversations: unknown, record?: { off?: Record<string, string>; sent?: readonly string[]; chats?: Record<string, unknown> }): CloudCopyPreview;
/** The automations that are on here and arrived switched off on My Cloud, by name. */
export function onHereOffThere(automations: unknown): string[];
/** What the person reads when a copy stopped: never an exception's own text. */
export function copyStopped(error: unknown, t?: (key: string, params?: Record<string, string | number>) => string): string;

export function createCloudCopy(deps: {
  store: { read(): unknown; write(value: unknown): void };
  send: { copy(): Promise<CloudSendOutcome>; checkCopy(options?: { stopped?(): boolean }): Promise<CloudMoveCheck>; snapshot?(): CloudSendSnapshot };
  /** My Cloud by the Admin's verified word, whatever it says about moves. */
  cloud(): null | { origin: string | null; account: string; ready: boolean; ended: boolean; verified?: boolean };
  /** A move's journal holds this computer, it has a bot or place move, or it does not run its own copy. */
  blocked(): boolean;
  /** What blocks is a move that began here and waits: Settings says so beside the button. */
  held?(): boolean;
  /** The one-time move starts by itself now, so the offer does not come up. */
  moveStarts?(): Promise<boolean>;
  frozen(): Promise<boolean>;
  bots(): Promise<number>;
  /** What a copy would carry now, counted. */
  counts?(): Promise<CloudCopyPreview | null>;
  /** Whether the offer may come up by itself. */
  asks?(): boolean;
  /** Whether My Cloud says it knows a copy (`copyChief`); null when it was not asked (asleep) or did not answer. The offer comes up only on true. */
  knows?(): Promise<boolean | null>;
  release?(): Promise<void>;
  onChange?(): void;
  now?(): number;
  log?(line: string): void;
  t?(key: string, params?: Record<string, string | number>): string;
}): {
  look(): Promise<void>;
  start(): Promise<void>;
  view(): CloudCopyView | null;
  running(): boolean;
  preview(): Promise<CloudCopyPreview | null>;
  state(): CloudCopyState;
  decline(): void;
  seen(): void;
  close(): void;
};
