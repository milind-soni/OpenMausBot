// What one save of a flipped folder changes (docs/design/threads-in-sqlite.md, sections 3 and 4 (c2)): the rows to
// write for each owner, and whether the file's records changed. A save that names what it changed serializes only
// that (a named thread, or a named owner's record); a whole pass serializes everything. Nothing is written here.
import type { OwnerText } from "./bots-text.ts";
import { flippedRecordText, permissionChanged, type HeldOwner } from "./registry-flipped-io.ts";
import { plan, ROW_KIND, type OwnerKind, type RowFile } from "./registry-rows.ts";
import { BOT_PERSISTENCE, ROOM_PERSISTENCE } from "./registry-store.ts";

export type RowOp =
  | { op: "upsert"; id: string; kind: OwnerKind; owner: string; seq: number; record: string }
  | { op: "seq"; id: string; kind: OwnerKind; owner: string; seq: number }
  | { op: "delete"; id: string; kind: OwnerKind; owner: string };

/** What a save named of one owner: some threads (and always its record), or everything of it. */
export type Named = Set<string> | true;

type Owner = { id: string; tasks?: readonly unknown[] | null; dm?: boolean };

export interface FilePlan {
  file: RowFile;
  kind: OwnerKind;
  ops: RowOp[];
  /** What the rows and the file hold of each owner this plan looked at, once it is written. */
  next: Map<string, HeldOwner>;
  /** The owners in the file's order after this save. */
  order: string[];
  /** Owners the save's list has that the file did not. */
  created: string[];
  /** Owners the file had that the save's list has not. */
  absent: string[];
  /** A record's text, the list of owners or their order changed: the file is written. */
  recordChanged: boolean;
  /** A bot's or room's own permission fields changed. */
  permission: boolean;
  duplicates: number;
}

export interface PlanInput {
  file: RowFile;
  owners: readonly Owner[];
  held(id: string): HeldOwner | undefined;
  /** What the rows already hold of an owner the file did not list (rows kept from before it left), or nothing. */
  heldInRows(id: string): HeldOwner | undefined;
  order: readonly string[];
  /** Given: only these owners are looked at, and of each only the threads named. Absent: every owner, whole. */
  named?: (id: string) => Named | undefined;
}

const threadIdOf = (task: unknown): string | undefined => {
  const id = (task as { threadId?: unknown } | null)?.threadId;
  return typeof id === "string" ? id : undefined;
};

/** An owner's threads as texts. A thread that is not named keeps the text the rows hold for its id. */
function threadTexts(owner: Owner, prev: HeldOwner | undefined, named: Named, serialize: (task: unknown) => unknown): { ids: (string | undefined)[]; texts: string[] } {
  const list = owner.tasks ?? [], ids: (string | undefined)[] = [], texts: string[] = [];
  let index: Map<string, number> | undefined;
  for (let i = 0; i < list.length; i++) {
    const task = i in list ? list[i] : null, id = threadIdOf(task);
    ids[i] = id;
    if (named !== true && prev && id !== undefined && !named.has(id)) {
      let at = prev.ids[i] === id ? i : -1;
      if (at < 0) {
        if (!index) { index = new Map(); for (let j = prev.ids.length - 1; j >= 0; j--) if (prev.ids[j] !== undefined) index.set(prev.ids[j]!, j); }
        at = index.get(id) ?? -1;
      }
      if (at >= 0) { texts[i] = prev.texts[at]!; continue; }
    }
    texts[i] = JSON.stringify(serialize(task)) ?? "null";
  }
  return { ids, texts };
}

export function planFile(input: PlanInput): FilePlan {
  const { file, owners } = input, kind = ROW_KIND[file];
  const persistence = (file === "bots" ? BOT_PERSISTENCE : ROOM_PERSISTENCE) as unknown as { record(owner: Owner, tasks: unknown): object; task(task: unknown): unknown };
  const out: FilePlan = { file, kind, ops: [], next: new Map(), order: [], created: [], absent: [], recordChanged: false, permission: false, duplicates: 0 };
  const counts = { duplicates: 0 }, seen = new Set<string>();
  for (const owner of owners) {
    if (seen.has(owner.id)) continue; // a repeated owner id: its first record is the one the store reads
    seen.add(owner.id);
    out.order.push(owner.id);
    const known = input.held(owner.id);
    const named = input.named ? input.named(owner.id) : true;
    if (known && named === undefined) continue;
    const prev = known ?? input.heldInRows(owner.id);
    if (!known) { out.created.push(owner.id); out.recordChanged = true; }
    const threadless = file === "groups" && owner.dm === true;
    const record = flippedRecordText(file, persistence.record(owner, undefined));
    if (known && record !== known.record) {
      out.recordChanged = true;
      if (permissionChanged(known.record, record)) out.permission = true;
    }
    const { ids, texts } = threadless ? { ids: [], texts: [] } : threadTexts(owner, prev, known ? named ?? true : true, persistence.task);
    const text = { id: owner.id, tasks: texts, ids } as unknown as OwnerText;
    const seqs = plan(kind, owner.id, prev ?? { ids: [], texts: [], seqs: [] }, text, out.ops as never, counts);
    out.next.set(owner.id, { ids, texts, seqs, record, threadless });
  }
  for (const id of input.order) if (!seen.has(id)) out.absent.push(id);
  if (out.absent.length || out.order.length !== input.order.length || out.order.some((id, at) => id !== input.order[at])) out.recordChanged = true;
  out.duplicates = counts.duplicates;
  return out;
}

/** What a whole plan holds that a narrowed one of the same list left out: a change no save named (tests, and the
 * count of what a compare pass repaired). */
export function leftOut(whole: FilePlan, narrowed: FilePlan): string[] {
  const has = new Set(narrowed.ops.map((op) => `${op.op}:${op.id}`));
  const out = whole.ops.filter((op) => !has.has(`${op.op}:${op.id}`)).map((op) => `${op.owner}/${op.id}`);
  if (whole.recordChanged && !narrowed.recordChanged) out.push("a record");
  return out;
}
