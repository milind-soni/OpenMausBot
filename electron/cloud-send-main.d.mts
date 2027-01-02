import type { CloudMoveCheck, CloudSendOutcome, CloudSendSession, CloudSendSnapshot } from "./cloud-send.mjs";

interface CloudTarget { origin: string; grant(): Promise<{ origin: string; code: string }> }

export function openOwnerSession(target: CloudTarget, fetchImpl: typeof fetch, options?: { label?: string; background?: boolean }): Promise<CloudSendSession>;

export function installCloudSend(deps: {
  ipcMain: { handle(channel: string, handler: (...args: any[]) => unknown): void };
  cloudPage(event: unknown): "local" | "cloud" | null;
  server(): { postMessage(message: unknown): void } | null | undefined;
  local(route: string, init?: { method?: string; timeoutMs?: number }): Promise<Response>;
  home(): CloudTarget | null;
  cookieFetch: typeof fetch;
  reconnect(origin: string): Promise<boolean>;
  power: { asleep(): boolean; hold?(): void };
  file(): string;
  window(): { isDestroyed(): boolean; webContents: { send(channel: string, value: unknown): void; mainFrame: { url: string } } } | null;
  localOrigin(): string;
  fetch?: typeof fetch;
  t?(key: string, params?: Record<string, string | number>): string;
  engineWaitMs?: number;
  patience?: { stallMs?: number; waits?: number[]; blips?: number[] };
  space?: { disk(): unknown; grow(sizeGb: number): Promise<unknown> };
  move?: () => { view(): unknown; seen(): unknown; retry(): Promise<unknown> } | null;
  botMove?: () => { view(): unknown; seen(): unknown } | null;
  /** The one session every pass of the move uses (move-session.mjs). */
  moveSession?: { open(target: CloudTarget): Promise<CloudSendSession> };
  /** The copy of this computer's bots to My Cloud (cloud-copy.mjs), whose line this computer's page shows, and the one
   * session its passes and checks use. */
  copy?: () => { view(): unknown } | null;
  copySession?: { open(target: CloudTarget): Promise<CloudSendSession> } | null;
}): {
  receive(proc: unknown, message: unknown): boolean;
  /** This computer's server's private port, asked as a send asks it: another move's sends share it. */
  handoff(what: { kind: string; [key: string]: unknown }): Promise<any>;
  move(options?: { final?: boolean; scope?: string; files?: boolean }): Promise<CloudSendOutcome>;
  check(options?: { scope?: string; stopped?(): boolean }): Promise<CloudMoveCheck>;
  /** The copies a move of chosen bots made on My Cloud that have not arrived, by bot; `line`: it is this computer's line. */
  halfway(): Record<string, { team?: string; line?: true; refused?: true }>;
  settled(ids: string[]): void;
  leaveLines(ids: string[], mine: { id: string; name: string }): Promise<string[]>;
  /** A copy of everything to My Cloud, which changes nothing on this computer, and its check. */
  copyPass(): Promise<CloudSendOutcome>;
  copyCheck(options?: { stopped?(): boolean }): Promise<CloudMoveCheck>;
  switches(): Record<string, boolean>;
  bringsHome(): Record<string, boolean>;
  forCopy(): { off: Record<string, "you" | "removed">; sent: string[]; chats: Record<string, unknown>; moved: number };
  movedAt(origin?: string | null): number;
  snapshot(): CloudSendSnapshot;
  publish(): void;
};
