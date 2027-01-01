import type { MovePlace, PlaceMoveEngineView } from "./place-move.mjs";

type Store = { read(): unknown; write(value: unknown): void };

export interface PlaceMoveTargets {
  on: boolean;
  places: Array<{ key: string; name: string; state: "ready" | "update" | "shared" | "offline" }>;
  moves: PlaceMoveEngineView[];
  /** The places a bot can come back to this computer from: the servers, and My Cloud when the person has one
   * (`onward` false: no move there begins now). */
  sources?: Array<{ key: string; name: string; state: "ready" | "update" | "shared" | "offline"; onward?: false }>;
  here?: { name: string };
  more?: PlaceMoveMore;
}

/** `cloud`: My Cloud as a place a bot of this computer goes to, `setup` when there is none yet, null when it takes none
 * now. `asks`: the cards bots put up to move that are on their way, each with its move once one runs. */
export interface PlaceMoveMore {
  cloud?: "ready" | "setup" | null;
  asks?: Array<import("./move-asks-main.mjs").MoveAskProgress & { move: PlaceMoveEngineView | null }>;
}

export function computerPlace(deps: { localRequest(route: string, init?: RequestInit): Promise<Response>; installation: string; name: string; environmentId: string }): MovePlace;
export function serverPlace(deps: { key: string; place: { origin: string; environmentId: string; name: string }; fetch: typeof fetch; t?(key: string, params?: Record<string, string | number>): string }): MovePlace;
export function cloudPlace(deps: { environmentId: string; name: string; open(): Promise<{ fetch(route: string, init?: RequestInit): Promise<Response> }> }): MovePlace;
export function livesOnKey(bot: unknown): string | null;
export function moveFacts(input: { bot: { id: string; name: string; modelSelection?: { instanceId?: string } }; instances: unknown; there: unknown; folder: string | null }): {
  bot: { id: string; name: string };
  ai: { name: string; kind: string } | null;
  folder: string | null;
};
/** What the step says of the project the bot works in, and whether the person's yes takes it along. */
export interface MoveCodeFacts { goes: boolean; lines: string[] }

export function installPlaceMove(deps: {
  ipcMain: { handle(channel: string, handler: (...args: any[]) => unknown): void };
  cloudPage(event: unknown): "local" | "cloud" | null;
  localRequest(route: string, init?: RequestInit): Promise<Response>;
  fetch: typeof fetch;
  ownPlaces(): { places(): any[] | null; place(key: string): any | null; knows(key: string): boolean; look?(): void } | null;
  cloud?(): { origin: string; open(): Promise<any>; done?(): void } | null;
  cloudTakes?(): boolean;
  arrived?(botId: string, fromKey: string): void;
  toCloud?: { has(botId: string): boolean; leave(botId: string): void; settle?(botId: string): Promise<"silent" | "refused" | null> };
  installation(): Promise<string | null>;
  journal: Store;
  sendState(file: string): Store;
  openPlace?(place: { id: string }): void;
  publish?(): void;
  blocked?(): boolean;
  more?(): PlaceMoveMore;
  now?(): number;
  log?(line: string): void;
  t?(key: string, params?: Record<string, string | number>): string;
  limits?: { bytes: number; files: number };
  lookMs?: number;
}): {
  kick(): Promise<void>;
  sweep(): boolean;
  shut(key: string): string | null;
  moving(): string[];
  going(botId: string): string | null;
  views(): PlaceMoveEngineView[];
  start(input: { bot: { id: string; name: string }; key: string; from?: string }): Promise<void>;
  cancel(botId: string): boolean;
  begin(botId: string, key: string): Promise<{ started: boolean }>;
  livesOn(botId: string): Promise<string | null>;
  open(key: string): Promise<{ name: string; session: any } | null>;
  targets(): Promise<PlaceMoveTargets>;
  close(): void;
};
