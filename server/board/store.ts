// `board.json` in the data folder: the Team Board's items. A file that is missing or unreadable is an empty board, and an
// item that does not parse is left out, so one bad record never hides the rest.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { BOARD_LABEL_KEY, BOARD_LIMITS, type BoardItem } from "../../shared/board.ts";
import { writeFileAtomic } from "../atomic.ts";

export const BOARD_FILE = "board.json";

const id = z.string().min(1).max(200);
const itemSchema = z.looseObject({
  threadId: id, groupId: id,
  title: z.string().min(1).max(BOARD_LIMITS.titleMax),
  details: z.string().optional(),
  state: z.enum(["waiting", "ready", "working", "needs_person", "done", "failed", "cancelled"]),
  needs: z.array(id).max(BOARD_LIMITS.needsMax),
  labels: z.record(z.string().regex(BOARD_LABEL_KEY), z.string().max(BOARD_LIMITS.labelValueMax))
    .refine((labels) => Object.keys(labels).length <= BOARD_LIMITS.labelsMax, "at most 12 labels"),
  decision: z.literal(true).optional(),
  handoff: z.object({
    target: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("person"), key: id, name: z.string() }),
      z.object({ kind: z.literal("bot"), id }),
    ]),
    dueAt: z.number().optional(), review: z.boolean(),
    phase: z.enum(["assigned", "accepted", "review", "returned", "approved"]),
    deliveries: z.array(z.object({ by: z.string(), at: z.number(), text: z.string(), file: z.object({ path: z.string().min(1), size: z.number(), modifiedAt: z.number() }).optional(), feedback: z.string().optional(), reviewer: z.string().optional() })),
  }).optional(),
  forBotId: id.optional(),
  forPerson: z.object({ key: id, name: z.string().max(200) }).optional(),
  forDepartment: z.string().max(200).optional(),
  holder: z.object({ botId: id, since: z.number() }).optional(),
  attempts: z.number().int().min(0),
  question: z.object({ text: z.string().max(BOARD_LIMITS.questionMax), askedAt: z.number(), person: z.string().max(200).optional(), name: z.string().max(200).optional() }).optional(),
  later: z.object({ at: z.number(), note: z.string() }).optional(),
  laterCount: z.number().int().min(0).optional(),
  result: z.string().optional(),
  createdBy: z.object({ kind: z.enum(["person", "bot"]), id: z.string(), name: z.string() }),
  createdAt: z.number(), updatedAt: z.number(),
});
const fileSchema = z.object({ version: z.literal(1), items: z.array(z.unknown()), repeats: z.array(z.unknown()).optional() });

export interface BoardFile {
  items: BoardItem[];
  /** Repeating items, kept as read until a version that knows them. */
  repeats: unknown[];
}

export function readBoardFile(file: string): BoardFile {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) return { items: [], repeats: [] };
    const items = parsed.data.items.flatMap((candidate) => {
      const item = itemSchema.safeParse(candidate);
      return item.success ? [item.data as BoardItem] : [];
    });
    return { items, repeats: parsed.data.repeats ?? [] };
  } catch {
    return { items: [], repeats: [] };
  }
}

export function writeBoardFile(file: string, board: BoardFile): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify({ version: 1, items: board.items, repeats: board.repeats }, null, 2), { mode: 0o600 });
}
