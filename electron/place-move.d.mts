type Store = { read(): unknown; write(value: unknown): void };
type Answer = { ok: boolean; status: number; body: any };

export interface MovePlace {
  key: string;
  id: string;
  name: string;
  environmentId: string;
  read(route: string, init?: RequestInit & { timeoutMs?: number }): Promise<Response>;
  session(): Promise<{ call(method: string, route: string, body?: unknown, options?: { timeoutMs?: number }): Promise<Answer>; upload?(route: string, bytes: Uint8Array, type: string): Promise<Answer>;
    fetch?(route: string, init?: RequestInit & { timeoutMs?: number }): Promise<Response>; close(): Promise<void> }>;
  via(through: <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>): MovePlace;
}

export interface PlaceMoveEngineView {
  bot: { id: string; name: string };
  to: { key: string; name: string };
  /** Only on a move that brings the bot to this computer: the place it comes from. */
  from?: { key: string; name: string };
  state: "moving" | "waiting" | "finishing" | "cancelling" | "failed" | "refused" | "done";
  step: string;
  cancel: boolean;
  progress?: { done: number; total: number };
  error?: string;
  code?: string;
  detail?: string;
  /** Once it arrived on this computer: what was on where it came from and stays off here, by name. */
  offHere?: { webhooks: string[]; tools: string[] };
  /** Once it arrived on this computer with its code: brought to its folder here, or in a checkout of its own beside a folder that
   * could not be (`left`; `partly`: some of its files may have changed). `stayed`: it could not be put here. */
  project?: { how: "forward" | "own"; folder: string; left?: string; partly?: true } | { how: "stayed" };
}

export const PLACE_MOVE_LIMITS: Readonly<{ bytes: number; files: number }>;
export const FREE_MARGIN_BYTES: number;
export const PLACE_WAIT_MS: number;
export const HOLD_RENEW_MS: number;
/** A place's own word (its description's capabilities) that it moves one bot. */
export function movesOneBot(capabilities: unknown): boolean;
export const PLACE_MOVE_REFUSALS: Readonly<Record<string, string>>;
export function pairFile(fromEnvironmentId: string, toEnvironmentId: string): string;
export function bothSignals(signal: AbortSignal, own?: AbortSignal | null): AbortSignal;
export function createGate(deps: { cancelled(): boolean; lookMs?: number }): {
  through<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  abort(): void;
  assert(): void;
  sleep(ms: number): Promise<void>;
};
export function botOnlyRead(place: Pick<MovePlace, "read">): (route: string, init?: { method?: string; timeoutMs?: number }) => Promise<Response>;
export function botOnlyRefusal(botId: string, method: string, route: string, body: unknown): string | null;
export function botOnlySession<S extends object>(session: S, options: { botId: string; from: { id: string; name: string }; log?(line: string): void }): S;

export function createPlaceMove(deps: {
  from(): MovePlace | null;
  to(key: string): MovePlace | null;
  forgotten?(key: string): boolean;
  journal: Store;
  sendState(file: string): Store;
  onChange?(): void;
  limits?: { bytes: number; files: number };
  lookMs?: number;
  renewMs?: number;
  now?(): number;
  timers?: { set(work: () => void, ms: number): unknown; clear(timer: unknown): void };
  patience?: object;
  createSend?: (deps: any) => any;
  log?(line: string): void;
  t?(key: string, params?: Record<string, string | number>): string;
}): {
  kick(): Promise<void>;
  views(): PlaceMoveEngineView[];
  start(input: { bot: { id: string; name: string }; key: string; from?: string; code?: { folder: string } | null }): Promise<void>;
  cancel(botId: string): boolean;
  retry(only?: string | null): Promise<void>;
  codeStuck(botId: string, key: string): { why: string; params: Record<string, string> } | null;
  seen(botId: string): void;
  going(botId: string): string | null;
  moving(): string[];
  movingWith(key: string): string[];
  close(): void;
};
