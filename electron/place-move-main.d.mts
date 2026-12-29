import type { MovePlace, PlaceMoveEngineView } from "./place-move.mjs";

type Store = { read(): unknown; write(value: unknown): void };

export interface PlaceMoveTargets {
  on: boolean;
  places: Array<{ key: string; name: string; state: "ready" | "update" | "shared" | "offline" }>;
  moves: PlaceMoveEngineView[];
  /** The places a bot can come back to this computer from: the servers, and My Cloud when the person has one. */
  sources?: Array<{ key: string; name: string; state: "ready" | "update" | "shared" | "offline" }>;
  here?: { name: string };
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
  arrived?(botId: string, fromKey: string): void;
  toCloud?: { has(botId: string): boolean; leave(botId: string): void; settle?(): Promise<void> };
  installation(): Promise<string | null>;
  journal: Store;
  sendState(file: string): Store;
  openPlace?(place: { id: string }): void;
  publish?(): void;
  blocked?(): boolean;
  now?(): number;
  log?(line: string): void;
  t?(key: string, params?: Record<string, string | number>): string;
  limits?: { bytes: number; files: number };
  lookMs?: number;
}): {
  kick(): Promise<void>;
  sweep(): boolean;
  moving(): string[];
  going(botId: string): string | null;
  views(): PlaceMoveEngineView[];
  start(input: { bot: { id: string; name: string }; key: string; from?: string }): Promise<void>;
  cancel(botId: string): boolean;
  targets(): Promise<PlaceMoveTargets>;
  close(): void;
};
