import type { MovePlace, MovePlaceKind } from "../packages/phone-protocol/src/move-ask.ts";

export interface MoveAskEntry {
  id: string; botId: string; bot: string; at: string; to: { key: string; kind: MovePlaceKind; name: string };
  phase: "accept" | "wait" | "start" | "move" | "arrive" | "tell"; at0: number; act?: { act: string; error?: string; wentOn?: boolean };
}
/** A card on its way as the page is told of it: `phase` "accept" and "wait" are before the move, "arrive" after it. */
export type MoveAskProgress = Pick<MoveAskEntry, "id" | "botId" | "phase" | "to">;

export function parseMoveAsks(value: unknown): MoveAskEntry[];
export function createMoveAsks(deps: {
  journal: { read(): unknown; write(value: unknown): void };
  livesOn(botId: string): Promise<string | null>;
  open(key: string): Promise<{ name: string; session: { call(method: string, route: string, body?: unknown): Promise<{ ok: boolean; status: number; body: any }> } } | null>;
  places(): Promise<MovePlace[]>;
  begin(botId: string, key: string): Promise<unknown>;
  moving(botId: string): { key: string; name: string; refused?: string } | null;
  letGo(botId: string, key: string): void;
  changed?(): void;
  lookMs?: number;
  now?(): number;
  timers?: { set(work: () => void, ms: number): unknown; clear(timer: unknown): void };
  log?(line: string): void;
  t?(key: string, params?: Record<string, string | number>): string;
}): {
  kick(): Promise<void>;
  accept(card: { id: string; botId: string; bot: string }, key: string): Promise<void>;
  view(): MoveAskProgress[];
  moving(): boolean;
  close(): void;
};
