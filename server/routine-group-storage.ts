import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic } from "./atomic.ts";
import { loadRequestReceipts } from "./routine-load.ts";
import type { RoutineRequestReceipt } from "./routine-request-receipt.ts";

const path = (file: string) => file + ".group-undo";
const group = (row: RoutineRequestReceipt) => row.previousBotIds && row.groupSnapshot &&
  (row.action === "delete" || row.action === "update");

type Rows = RoutineRequestReceipt[];
function validated(rows: unknown): Rows {
  const saved = loadRequestReceipts(rows).filter(group);
  if (!Array.isArray(rows) || saved.length !== rows.length) throw new Error("Invalid group automation recovery data");
  return saved;
}

function write(file: string, value: Rows | { stable: Rows; pending: Rows; staged?: string; unresolved?: Rows }, unresolved: Rows = []) {
  if (unresolved.length) value = { ...(Array.isArray(value) ? { stable: value, pending: [] } : value), unresolved };
  writeFileAtomic(path(file), JSON.stringify(value), { mode: 0o600 });
}

function finalize(file: string, rows: Rows, unresolved: Rows) {
  try { write(file, rows, unresolved); }
  catch { console.error("Group Undo finalization failed. Keep scheduler receipts until recovery."); }
}

// Rename consumes the unique scheduler temp. Only an intact uncommitted restore can be retried after a downgrade.
function interruptedRestore(file: string, suffix: unknown, pending: Rows) {
  const row = pending[0];
  if (pending.length !== 1 || !row || (!row.restoredId && row.restoredRevision === undefined) ||
      typeof suffix !== "string" || !/^\.\d+\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(suffix)) return;
  const tmp = file + suffix;
  try {
    const stat = lstatSync(tmp);
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) return;
    const disk = JSON.parse(readFileSync(tmp, "utf8"));
    if (!loadRequestReceipts(disk.routineRequestReceipts).some(item => isDeepStrictEqual(item, row)) ||
        !disk.routines.some((item: { id: string; updatedAt?: number }) => row.action === "delete"
          ? item.id === row.restoredId : item.id === row.resultId && item.updatedAt === row.restoredRevision)) return;
    const prior = { ...row };
    delete prior.restoredId;
    delete prior.restoredRevision;
    return { tmp, prior };
  } catch { return; }
}

export function restoreGroupReceipts(file: string, receipts: Rows, unresolved: Rows = []) {
  try {
    const data = JSON.parse(readFileSync(path(file), "utf8"));
    const saved = validated(Array.isArray(data) ? data : data.stable);
    const known = new Map(receipts.map(row => [row.requestId, row]));
    if (!Array.isArray(data)) {
      const pending = validated(data.pending);
      const deferred = validated(data.unresolved ?? []).filter(row => !known.has(row.requestId));
      unresolved.push(...deferred);
      const interrupted = interruptedRestore(file, data.staged, pending);
      if (interrupted && !known.has(interrupted.prior.requestId)) {
        const prior = saved.concat(interrupted.prior);
        write(file, prior, unresolved);
        try { unlinkSync(interrupted.tmp); } catch { console.warn("Could not remove interrupted scheduler temp"); }
        return receipts.concat(prior.filter(row => !known.has(row.requestId)));
      }
      const confirmed = pending.filter(row => isDeepStrictEqual(known.get(row.requestId), row));
      unresolved.push(...pending.filter(row => !known.has(row.requestId)));
      if (confirmed.length === pending.length) finalize(file, saved.concat(confirmed), deferred);
    }
    return receipts.concat(saved.filter(row => !known.has(row.requestId)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return receipts;
    console.error("Could not read group Undo recovery data. Using scheduler receipts only.");
    return receipts;
  }
}

function primary(file: string) {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function saveGroupChange(file: string, before: Rows, after: Rows, save: (stage?: (tmp: string) => void) => void, unresolved: Rows = []) {
  const prior = before.filter(group), next = after.filter(group);
  if (!prior.length && !next.length) return save();
  const previous = new Map(prior.map(row => [row.requestId, row]));
  const stable: Rows = [], pending: Rows = [];
  for (const row of next) {
    if (isDeepStrictEqual(previous.get(row.requestId), row)) stable.push(row);
    else pending.push(row);
  }
  if (stable.length === prior.length && !pending.length) return save();
  const original = primary(file);
  // A changed restore receipt must never fall back to its earlier, replayable version.
  const restoring = pending.length === 1 && (pending[0]?.restoredId || pending[0]?.restoredRevision !== undefined);
  if (!restoring) write(file, pending.length ? { stable, pending } : stable, unresolved);
  try {
    save(tmp => {
      if (primary(file) !== original) throw new Error("Scheduler changed during group save");
      if (restoring) write(file, { stable, pending, staged: tmp.slice(file.length) }, unresolved);
    });
  }
  catch (error) {
    if (primary(file) === original) write(file, prior, unresolved);
    throw error;
  }
  if (pending.length) finalize(file, next, unresolved);
}
