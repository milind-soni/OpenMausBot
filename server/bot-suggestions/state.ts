import { readFileSync } from "node:fs";
import { z } from "zod";

import { SUGGESTION_LEVELS } from "../../shared/suggestion-level.ts";
import { OwnedFile } from "../atomic.ts";
import { keepNewest } from "../host/check-plan.ts";
import type { SuggestionKind, SuggestionLevel } from "./types.ts";

const MAX_ROWS = 200;
const MAX_DATED = 20;

/** A message something rests on. */
export interface Source { botId: string; threadId: string; messageId: string }
export interface SuggestionRow { id: string; at: number; botId: string; threadId: string; messageId: string; instanceId: string; from: Source[]; kind: SuggestionKind; urgent?: true; dueAt?: number; summary: string; outcome?: "taken" | "declined" | "none"; settledAt?: number }
export interface DatedRow { id: string; instanceId: string; from: Source[]; what: string; /** As `Dated.due`. */ due: string; dueAt: number; clash?: true; /** Answers that could not be used. */ writes: number; /** The last writing call. */ triedAt?: number }
export interface SuggestionState { version: 1; introduced?: true; stoppedAt?: number; restartedAt?: number; level?: SuggestionLevel; lastLookAt?: number; looks: { day: string; count: number }; seen: Record<string, number>; rows: SuggestionRow[]; dated: DatedRow[]; /** The wake a sleeping Cloud was last told, and the day it last used one. */ wakeAt?: number; wokeOn?: string }

// A date formatter throws on a time out of its range.
const time = z.number().min(0).max(4e12);
const chat = { botId: z.string(), threadId: z.string() };
const from = z.array(z.object({ ...chat, messageId: z.string() }));
const stateSchema: z.ZodType<SuggestionState> = z.object({
  version: z.literal(1),
  introduced: z.literal(true).optional(),
  stoppedAt: time.optional(),
  restartedAt: time.optional(),
  level: z.enum(SUGGESTION_LEVELS).optional(),
  lastLookAt: time.optional(),
  looks: z.object({ day: z.string(), count: z.number() }),
  seen: z.record(z.string(), time),
  rows: z.array(z.object({
    id: z.string(), at: time, ...chat, messageId: z.string(), instanceId: z.string(), from,
    kind: z.enum(["loose-end", "next-step", "repeat", "conflict", "idea"]), urgent: z.literal(true).optional(), dueAt: time.optional(), summary: z.string(),
    outcome: z.enum(["taken", "declined", "none"]).optional(), settledAt: time.optional(),
  })),
  dated: z.array(z.object({
    id: z.string(), instanceId: z.string(), from,
    what: z.string(), due: z.string(), dueAt: time, clash: z.literal(true).optional(), writes: z.number(), triedAt: time.optional(),
  })),
  wakeAt: time.optional(),
  wokeOn: z.string().optional(),
});

const textOf = (state: SuggestionState) => `${JSON.stringify(state)}\n`;

export function openSuggestionState(file: string): { get(): SuggestionState; set(next: SuggestionState): void; forgetBot(botId: string): void; forgetThread(threadId: string): void } {
  const disk = new OwnedFile(file, { mode: 0o600 });
  let state: SuggestionState = { version: 1, looks: { day: "", count: 0 }, seen: {}, rows: [], dated: [] };
  try {
    state = stateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // No file yet, or not one of ours: nothing suggested so far.
  }
  disk.loaded(textOf(state));

  function set(next: SuggestionState): void {
    // The schema drops any field it does not name, so no chat text or quote can reach the file.
    state = stateSchema.parse({ ...next, rows: keepNewest(next.rows, MAX_ROWS), dated: [...next.dated].sort((a, b) => a.dueAt - b.dueAt).slice(0, MAX_DATED) });
    try {
      disk.write(textOf(state));
    } catch (error) {
      console.warn(`suggestions: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const forget = (gone: (chat: { botId: string; threadId: string }) => boolean) =>
    set({ ...state, rows: state.rows.filter((row) => !gone(row) && !row.from.some(gone)), dated: state.dated.filter((item) => !item.from.some(gone)) });

  return {
    get: () => state,
    set,
    forgetBot: (botId) => forget((chat) => chat.botId === botId),
    forgetThread: (threadId) => forget((chat) => chat.threadId === threadId),
  };
}
