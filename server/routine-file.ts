// routines.json as it is read at start, and again while it cannot be read. A file that is there but unreadable is never
// taken for an empty one: the caller refuses every save while it stays so, a copy is set aside the first time each
// unreadable content is seen, and the read is tried again until it works.
import { readFileSync } from "node:fs";

import type { RoutineHoldCause } from "../shared/routines.ts";
import { attachmentsMalformed } from "./routine-attachments.ts";
import { loadEventReceipts, type EventRunReceipt } from "./routine-event-receipts.ts";
import { holdCauses } from "./routine-holds.ts";
import { loadRequestReceipts, loadRoutine, loadRun } from "./routine-load.ts";
import { loadOwnerNotices, type RoutineOwnerNotice } from "./routine-recovery.ts";
import type { Routine, RoutineRequestReceipt, RoutineRun } from "./routines.ts";

/** While routines.json cannot be read, the read is tried again this often. */
export const UNREADABLE_RETRY_MS = 60_000;
/** The document contents without the raw file text. */
export interface RoutineDocument {
  routines: Routine[];
  /** Rows whose schedule could not load: written back unchanged. */
  unloadedRoutines: Routine[];
  runs: RoutineRun[];
  malformedAttachments: boolean;
  routineRequestReceipts: RoutineRequestReceipt[];
  webhookRunReceipts: EventRunReceipt[];
  frozenPending: boolean;
  ownerNotices: RoutineOwnerNotice[];
  holds: RoutineHoldCause[];
  startupLaunchId: string | undefined;
  /** The one look for routines an earlier version switched off (routine-no-start.ts) was taken. */
  noStartOffsChecked: boolean;
}

export interface RoutineFileContents extends RoutineDocument {
  text: string;
}

/** `reason` never quotes the file: a JSON error can echo a fragment of it. */
export type RoutineFileRead = { state: "missing" } | { state: "unreadable"; reason: string } | ({ state: "ok" } & RoutineFileContents);

/** Parse a previously-deserialized routines document value. Returns the validated contents, or an unreadable reason.
 * `reason` never quotes the file: a JSON error can echo a fragment of it. */
export function parseRoutineDocument(value: unknown, now: number): { state: "unreadable"; reason: string } | ({ state: "ok" } & RoutineDocument) {
  const disk = value as Record<string, unknown> | null;
  if (disk === null || typeof disk !== "object" || Array.isArray(disk)) return { state: "unreadable", reason: "Invalid routines file" };
  for (const key of ["routines", "runs", "routineRequestReceipts", "webhookRunReceipts"]) {
    if (key in disk && !Array.isArray(disk[key])) return { state: "unreadable", reason: `Invalid routines file: ${key} is not a list` };
  }
  const saved = (disk.routines ?? []) as Routine[], unloadedRoutines: Routine[] = [];
  const routines = saved.flatMap((routine) => {
    const loaded = loadRoutine(routine, now);
    if (loaded) return [loaded];
    console.warn(`routines: keeping ${String(routine.id)} on disk unscheduled; its schedule could not load`);
    unloadedRoutines.push(routine);
    return [];
  });
  const runs = ((disk.runs ?? []) as RoutineRun[]).map(loadRun);
  return {
    state: "ok", routines, unloadedRoutines, runs,
    malformedAttachments: attachmentsMalformed([...saved, ...((disk.runs ?? []) as RoutineRun[])]),
    routineRequestReceipts: loadRequestReceipts(disk.routineRequestReceipts),
    webhookRunReceipts: loadEventReceipts(disk.webhookRunReceipts, runs, now),
    frozenPending: disk.frozenResultsCleared !== true,
    ownerNotices: loadOwnerNotices(disk.ownerNotices),
    holds: holdCauses(disk.holds),
    startupLaunchId: typeof disk.startupLaunchId === "string" ? disk.startupLaunchId : undefined,
    noStartOffsChecked: disk.noStartOffsChecked === true,
  };
}

export function readRoutineFile(file: string, now: number): RoutineFileRead {
  try {
    const text = readFileSync(file, "utf8"), value = JSON.parse(text) as Record<string, unknown> | null;
    const parsed = parseRoutineDocument(value, now);
    if (parsed.state !== "ok") return parsed;
    return { text, ...parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "unreadable", reason: error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : "unable to read routines" };
  }
}

interface RoutineFileDocument {
  version: 1;
  frozenResultsCleared?: true;
  routines: Routine[];
  runs: RoutineRun[];
  routineRequestReceipts: RoutineRequestReceipt[];
  webhookRunReceipts: EventRunReceipt[];
  startupLaunchId?: string;
  noStartOffsChecked?: true;
  ownerNotices?: RoutineOwnerNotice[];
  holds?: RoutineHoldCause[];
}

/** Build the serializable object that `save()` writes as JSON. The shape and conditional inclusions match `save()`
 * exactly so the serialized JSON is byte-identical for the same state. */
export function routineDocumentOf(state: {
  frozenPending: boolean;
  routines: readonly Routine[];
  unloadedRoutines: readonly Routine[];
  runs: readonly RoutineRun[];
  routineRequestReceipts: readonly RoutineRequestReceipt[];
  webhookRunReceipts: readonly EventRunReceipt[];
  startupLaunchId: string | undefined;
  noStartOffsChecked: boolean;
  ownerNotices: readonly RoutineOwnerNotice[];
  holds: readonly RoutineHoldCause[];
}): RoutineFileDocument {
  return {
    version: 1,
    ...(state.frozenPending ? {} : { frozenResultsCleared: true as const }),
    routines: [...state.routines, ...state.unloadedRoutines],
    runs: state.runs as RoutineRun[],
    routineRequestReceipts: state.routineRequestReceipts as RoutineRequestReceipt[],
    webhookRunReceipts: state.webhookRunReceipts as EventRunReceipt[],
    ...(state.startupLaunchId === undefined ? {} : { startupLaunchId: state.startupLaunchId }),
    ...(state.noStartOffsChecked ? { noStartOffsChecked: true as const } : {}),
    ...(state.ownerNotices.length ? { ownerNotices: state.ownerNotices as RoutineOwnerNotice[] } : {}),
    ...(state.holds.length ? { holds: state.holds as RoutineHoldCause[] } : {}),
  };
}

export { keepUnreadableAside } from "./unreadable-aside.ts";
