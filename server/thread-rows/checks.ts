// The test checks of the thread rows (OMB_THREAD_ROWS_CHECK=1 or trace; docs/design/threads-in-sqlite.md, section 4 (b)):
//   1. after each flush, the rows equal the file as it is on disk, read and parsed again (never the writer's own strings);
//   2. a save that names what it changed (upsertThread/upsertThreads) must name every thread it changed: the text built
//      from the named threads only must equal the whole serialization, as a flipped folder would write it.
// Check 2 is how every unnamed in-place change is found before the flip. By itself it names the save that exposed the
// change; in trace mode it also prints the line that made it (trace.ts).
import { readFileSync } from "node:fs";

import { ownerText, serializeOwner, textsOfFile, type OwnerPersistence, type RegistryText } from "../bots-text.ts";
import { BOT_PERSISTENCE, persistedBots } from "../registry-store.ts";
import type { OwnerKind, RowRegistry } from "../registry-rows.ts";
import type { BotRecord, TaskRecord } from "../store.ts";
import { changeStacks } from "./trace.ts";

/** Check 1: throws when the rows of `kind` differ from the file at `path`. Owners whose rows a verifier repair wrote from
 * memory are skipped (rows run ahead of the file until its whole pass). */
export function checkRowsEqualFile(rows: RowRegistry, kind: OwnerKind, path: string, persistence: OwnerPersistence<never, never>, written: string): void {
  const db = rows.database;
  if (!db) return;
  const text = readFileSync(path, "utf8");
  // A save that failed just after its rename left the disk ahead of what the writer knows it wrote, and a next save
  // with the old text is skipped (atomic.ts OwnedFile): the file is not this save's, so it says nothing of the rows.
  if (text !== written) return;
  const owners = textsOfFile(text, persistence);
  const stored = new Map<string, { id: string; record: string }[]>();
  for (const row of db.prepare("SELECT thread_id, owner_id, record FROM threads WHERE owner_kind = ? ORDER BY owner_id, seq").all(kind) as { thread_id: string; owner_id: string; record: string }[]) {
    let list = stored.get(row.owner_id);
    if (!list) stored.set(row.owner_id, list = []);
    list.push({ id: row.thread_id, record: row.record });
  }
  const seenOwners = new Set<string>();
  for (const owner of owners) {
    if (seenOwners.has(owner.id)) continue;
    seenOwners.add(owner.id);
    if (rows.held.get(`${kind}:${owner.id}`)?.base) { stored.delete(owner.id); continue; }
    const expected: { id: string; record: string }[] = [], ids = new Set<string>();
    owner.ids?.forEach((id, i) => { if (id !== undefined && !ids.has(id)) { ids.add(id); expected.push({ id, record: owner.tasks![i]! }); } });
    const actual = stored.get(owner.id) ?? [];
    stored.delete(owner.id);
    const at = expected.findIndex((one, i) => actual[i]?.id !== one.id || actual[i]?.record !== one.record);
    if (at >= 0 || actual.length !== expected.length) {
      const one = expected[at] ?? actual[expected.length];
      throw new Error(`thread rows check: the rows of ${kind} ${owner.id} differ from ${path} (thread ${one?.id ?? "?"} at ${at < 0 ? expected.length : at}: ${at >= 0 ? (actual[at] ? "different text or order" : "missing") : "extra row"})`);
    }
  }
  for (const [owner, list] of stored) if (list.length && !rows.held.get(`${kind}:${owner}`)?.base) throw new Error(`thread rows check: ${list.length} rows of ${kind} ${owner}, which ${path} does not hold`);
}

/** Check 2: throws when the whole text of `bots` holds a thread change no save named since the last write. */
export function checkNamedSave(text: RegistryText<BotRecord, TaskRecord>, bots: readonly BotRecord[], trace: boolean): void {
  const narrowed = text.build(bots, true);
  if (narrowed.text === JSON.stringify(persistedBots(bots))) return;
  const problems: string[] = [];
  bots.forEach((bot, index) => {
    const whole = serializeOwner(bot, BOT_PERSISTENCE), built = narrowed.texts[index]!;
    if (ownerText(whole) === ownerText(built)) return;
    const threads = (whole.tasks ?? []).flatMap((task, i) => task === built.tasks?.[i] ? [] : [i]);
    if (!threads.length) { problems.push(`bot ${bot.id}'s own record`); return; }
    for (const i of threads) {
      const task = bot.tasks![i]!, fields = changedFields(built.tasks?.[i], whole.tasks![i]!);
      const stacks = trace ? changeStacks(task) : undefined;
      problems.push(`thread ${task.threadId} of bot ${bot.id} (${fields.join(", ") || "its text"})${stacks ? fields.map((field) => stacks.get(field) ? `\n    ${field} was set at:\n      ${stacks.get(field)}` : `\n    ${field}: no recorded stack (added or deleted)`).join("") : ""}`);
    }
  });
  const error = new Error(`thread rows check: a save changed what it did not name: ${problems.join("; ")}. Name the thread in its save (ThreadChange, upsertThread or changedInPlace)${trace ? "" : "; OMB_THREAD_ROWS_CHECK=trace prints the line that made the change"}.`);
  // A deferred save's failure is only logged (save-batch.ts); the test setup fails the test from this list.
  ((globalThis as { ombThreadRowsCheckFailures?: string[] }).ombThreadRowsCheckFailures ??= []).push(error.message);
  throw error;
}

function changedFields(before: string | undefined, after: string): string[] {
  let a: Record<string, unknown> = {}, b: Record<string, unknown> = {};
  try { a = before ? JSON.parse(before) as Record<string, unknown> : {}; b = JSON.parse(after) as Record<string, unknown>; } catch { return []; }
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}
