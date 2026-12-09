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
  /** For bots: the safety fields of a record and of a thread (bot-safety-digest.ts). A narrowed plan compares them for
   * every bot and every thread, named or not, so a permission changed in place is never left out of the next save. */
  safety?: { owner(owner: unknown): string; thread(task: unknown): string | undefined };
}

type Safety = NonNullable<PlanInput["safety"]>;
const NONE: ReadonlySet<string> = new Set();

const threadIdOf = (task: unknown): string | undefined => {
  const id = (task as { threadId?: unknown } | null)?.threadId;
  return typeof id === "string" ? id : undefined;
};

/** Every thread of an owner as its text, in list order (a hole or a value that serializes to nothing is `null`). */
function threadTexts(owner: Owner, serialize: (task: unknown) => unknown): { ids: (string | undefined)[]; texts: string[] } {
  const list = owner.tasks ?? [], ids: (string | undefined)[] = [], texts: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const task = i in list ? list[i] : null;
    ids[i] = threadIdOf(task);
    texts[i] = JSON.stringify(serialize(task)) ?? "null";
  }
  return { ids, texts };
}

/**
 * The common narrowed saves without a pass that serializes or allocates per thread: the same threads in the same
 * places, or up to four new ones in front of them (a new thread, a fork). One comparison of ids (and of safety fields)
 * per thread; only the named threads, and any whose safety fields moved, are serialized. Returns null for anything
 * else (a deletion, a re-ordered list, an entry that is not a thread), which the general plan handles.
 */
function narrowedThreads(kind: OwnerKind, owner: Owner, prev: HeldOwner, named: ReadonlySet<string>, serialize: (task: unknown) => unknown, ops: RowOp[], safety: Safety | undefined): (Pick<HeldOwner, "ids" | "texts" | "seqs"> & { threadSafety?: (string | undefined)[] }) | null {
  const list = owner.tasks ?? [], kept = prev.ids.length, added = list.length - kept;
  const was = prev.safety?.threads;
  if (safety && !was) return null;
  if (added < 0) return oneRunGone(kind, owner, prev, named, serialize, ops, safety);
  if (added > 4 || (added > 0 && kept === 0)) return null;
  const changed: number[] = [];
  for (let j = 0; j < kept; j++) {
    const task = list[added + j], id = threadIdOf(task);
    if (id === undefined || id !== prev.ids[j] || prev.seqs[j] === undefined) return null;
    if ((named.size && named.has(id)) || (safety && safety.thread(task) !== was![j])) changed.push(j);
  }
  const fresh: string[] = [];
  for (let i = 0; i < added; i++) {
    const id = threadIdOf(list[i]);
    if (id === undefined || fresh.includes(id) || prev.ids.includes(id)) return null;
    fresh.push(id);
  }
  let { ids, texts, seqs } = prev, threadSafety = was;
  if (added) {
    const first = prev.seqs[0]!, made = fresh.map((id, i) => ({ id, seq: first - (added - i), text: JSON.stringify(serialize(list[i])) ?? "null" }));
    for (const one of made) ops.push({ op: "upsert", id: one.id, kind, owner: owner.id, seq: one.seq, record: one.text });
    ids = [...fresh, ...prev.ids];
    texts = [...made.map((one) => one.text), ...prev.texts];
    seqs = [...made.map((one) => one.seq), ...prev.seqs];
    if (safety) threadSafety = [...fresh.map((_, i) => safety.thread(list[i])), ...was!];
  }
  for (const j of changed) {
    const task = list[added + j], text = JSON.stringify(serialize(task)) ?? "null";
    if (safety) {
      if (threadSafety === was) threadSafety = was!.slice();
      threadSafety![added + j] = safety.thread(task);
    }
    if (text === prev.texts[j]) continue;
    if (texts === prev.texts) texts = prev.texts.slice();
    texts[added + j] = text;
    ops.push({ op: "upsert", id: prev.ids[j]!, kind, owner: owner.id, seq: prev.seqs[j]!, record: text });
  }
  return { ids, texts, seqs, ...(threadSafety ? { threadSafety } : {}) };
}

/** One run of threads left the list (a person deleted one, or several that were next to each other) and every other
 * thread is where it was: the run's rows are named for deletion and nothing else is serialized, unless it is named or
 * its safety fields moved. Returns null when the list changed in any other way. */
function oneRunGone(kind: OwnerKind, owner: Owner, prev: HeldOwner, named: ReadonlySet<string>, serialize: (task: unknown) => unknown, ops: RowOp[], safety: Safety | undefined): (Pick<HeldOwner, "ids" | "texts" | "seqs"> & { threadSafety?: (string | undefined)[] }) | null {
  const list = owner.tasks ?? [], gone = prev.ids.length - list.length, was = prev.safety?.threads;
  let at = 0;
  while (at < list.length && threadIdOf(list[at]) === prev.ids[at] && prev.ids[at] !== undefined) at++;
  const from = (i: number) => (i < at ? i : i + gone);
  const changed: number[] = [];
  for (let i = 0; i < list.length; i++) {
    const task = list[i], id = threadIdOf(task), j = from(i);
    if (id === undefined || id !== prev.ids[j] || prev.seqs[j] === undefined) return null;
    if ((named.size && named.has(id)) || (safety && safety.thread(task) !== was![j])) changed.push(i);
  }
  const left = prev.ids.slice(at, at + gone);
  if (left.some((id) => id === undefined)) return null;
  const without = <T,>(values: readonly T[]): T[] => [...values.slice(0, at), ...values.slice(at + gone)];
  const ids = without(prev.ids), texts = without(prev.texts), seqs = without(prev.seqs), threadSafety = was ? without(was) : undefined;
  for (const id of left) ops.push({ op: "delete", id: id!, kind, owner: owner.id });
  for (const i of changed) {
    const task = list[i], text = JSON.stringify(serialize(task)) ?? "null";
    if (threadSafety) threadSafety[i] = safety!.thread(task);
    if (text === texts[i]) continue;
    texts[i] = text;
    ops.push({ op: "upsert", id: ids[i]!, kind, owner: owner.id, seq: seqs[i]!, record: text });
  }
  return { ids, texts, seqs, ...(threadSafety ? { threadSafety } : {}) };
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
    const known = input.held(owner.id), safety = input.safety;
    let named = input.named ? input.named(owner.id) : true;
    const threadless = file === "groups" && owner.dm === true;
    const ownerSafety = safety?.owner(owner);
    if (known && named !== true) {
      // A narrowed look at this owner: its record when it was named (or its own safety fields moved), and of its
      // threads the named ones and any whose safety fields moved.
      const before = out.ops.length;
      const quick = threadless ? { ids: known.ids, texts: known.texts, seqs: known.seqs } : narrowedThreads(kind, owner, known, named ?? NONE, persistence.task, out.ops, safety);
      if (quick) {
        const recordNamed = named !== undefined || (safety !== undefined && ownerSafety !== known.safety?.owner);
        if (!recordNamed && out.ops.length === before) continue;
        const record = recordNamed ? flippedRecordText(file, persistence.record(owner, undefined)) : known.record;
        if (record !== known.record) {
          out.recordChanged = true;
          if (permissionChanged(known.record, record)) out.permission = true;
        }
        const { threadSafety, ...rows } = quick as typeof quick & { threadSafety?: (string | undefined)[] };
        out.next.set(owner.id, { ...rows, record, threadless, ...(safety ? { safety: { owner: ownerSafety!, threads: threadSafety ?? [] } } : {}) });
        continue;
      }
      // Its list changed in a way the narrowed look does not follow: everything of it is looked at.
      out.ops.length = before;
      named = true;
    }
    const prev = known ?? input.heldInRows(owner.id);
    if (!known) { out.created.push(owner.id); out.recordChanged = true; }
    const record = flippedRecordText(file, persistence.record(owner, undefined));
    if (known && record !== known.record) {
      out.recordChanged = true;
      if (permissionChanged(known.record, record)) out.permission = true;
    }
    const { ids, texts } = threadless ? { ids: [], texts: [] } : threadTexts(owner, persistence.task);
    const text = { id: owner.id, tasks: texts, ids } as unknown as OwnerText;
    const seqs = plan(kind, owner.id, prev ?? { ids: [], texts: [], seqs: [] }, text, out.ops as never, counts);
    const list = owner.tasks ?? [];
    out.next.set(owner.id, { ids, texts, seqs, record, threadless, ...(safety ? { safety: { owner: ownerSafety!, threads: ids.map((_, at) => safety.thread(list[at])) } } : {}) });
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
