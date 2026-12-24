// The text of bots.json and groups.json, kept as one serialized string per thread and, per owner (a bot or a room), the
// text of its record around its thread list. A save that names its owners serializes only those, and of a named owner
// only the threads it names; a layout that keeps threads as rows (docs/design/threads-in-sqlite.md, stage b) writes each
// row from exactly the bytes its thread has in the file.
// Owners change in place all over the store and nothing here is told of it, so a narrowed text is only built while the
// list holds the same owner objects in the same places as at the last write; anything else serializes every owner. A
// thread's text is reused only while it is the same object in its owner's list and no save named it.
// Known open risk: a change made in place to an owner, or to a thread, that no save named is missing from a narrowed
// text, and is written by the next whole serialization (at most a moment later), so a crash in between loses it. In tests
// and fixture servers every narrowed text is compared with the whole serialization (registry-store.ts assertNarrowed), so
// such a change fails there. A change to what a bot may do is the exception: every bot's safety digest (its threads'
// safety fields included) is compared on each narrowed text, and a bot whose digest moved is serialized whole.
import { createHash, hash, randomUUID } from "node:crypto";

/** How a file persists an owner: its record with `tasks` replaced by what is given (`undefined` when it has none), and
 * one thread. `record(owner, owner.tasks.map(task))` is the owner as stored. */
export type OwnerPersistence<O, T> = {
  record: (owner: O, tasks: unknown) => object;
  task: (task: T) => unknown;
};

type Owner<T> = { id: string; tasks?: T[] | null };
type Thread = { threadId: string };

/** One owner as last serialized, and the pieces its text is made of. */
export interface OwnerText {
  readonly id: string;
  /** The record's text before its thread list; the whole text when `split` is false. */
  readonly head: string;
  /** The record's text after its thread list ("" when `split` is false). */
  readonly tail: string;
  /** The record was serialized around a stand-in for its threads; false when it has none or could not be split, and
   * then its threads' texts (when it has any) are inside `head` as well. */
  readonly split: boolean;
  /** Each thread's text in `tasks` order, as it is in the file; undefined when the owner has no `tasks`. */
  readonly tasks: readonly string[] | undefined;
  /** Each thread's id, in the same order (undefined for an entry that is not a thread). */
  readonly ids: readonly (string | undefined)[] | undefined;
  /** The thread objects the texts were made from. */
  readonly objects: readonly unknown[] | undefined;
  /** sha256 (base64) of each thread's text, filled in by ownerHash. */
  hashes?: (string | undefined)[];
  /** The record's hash, folded from its own text and its threads' hashes, filled in by ownerHash. */
  hash?: string;
}

/** Stands in for the threads while a record is serialized; never a value a person could have written by chance, and
 * looked for exactly once (else the owner is serialized whole). */
const TASKS_STAND_IN = `\u0000tasks:${randomUUID()}`;
const STAND_IN_TEXT = JSON.stringify(TASKS_STAND_IN);

/** The owner's text: `JSON.stringify(record(owner, owner.tasks.map(task)))`, byte for byte. */
export const ownerText = (owner: OwnerText): string => owner.split ? `${owner.head}[${owner.tasks!.join(",")}]${owner.tail}` : owner.head;

/** The file's text: the owners' texts as one JSON array. */
export const fileText = (owners: readonly OwnerText[]): string => `[${owners.map(ownerText).join(",")}]`;

/** What may be reused from the owner's last text: every thread not named, while it is the same object. */
type Reuse = { prev: OwnerText; named: ReadonlySet<string> };

/** Where `task` was in `prev`, or -1: the same place first, then a lookup built once. */
function finder(prev: OwnerText | undefined): (task: unknown, at: number) => number {
  if (!prev?.objects) return () => -1;
  const objects = prev.objects;
  let index: Map<unknown, number> | undefined;
  return (task, at) => {
    if (objects[at] === task) return at;
    if (!index) { index = new Map(); for (let i = objects.length - 1; i >= 0; i--) index.set(objects[i], i); }
    return index.get(task) ?? -1;
  };
}

/**
 * One owner's text. With `reuse`, a thread that is the same object as in `reuse.prev` and not named keeps its text. With
 * `same`, a thread serialized again whose text equals its text in `same` keeps the old string (and its hash), so an
 * unchanged thread costs one comparison downstream instead of a hash and a row write.
 */
export function serializeOwner<O extends Owner<T>, T>(owner: O, persist: OwnerPersistence<O, T>, reuse?: Reuse, same?: OwnerText): OwnerText {
  const list = owner.tasks;
  if (list == null) return { id: owner.id, head: JSON.stringify(persist.record(owner, undefined)), tail: "", split: false, tasks: undefined, ids: undefined, objects: undefined };
  const prev = reuse?.prev ?? same;
  const find = finder(prev);
  const tasks: string[] = [], ids: (string | undefined)[] = [];
  const hashes: (string | undefined)[] | undefined = prev?.hashes ? [] : undefined;
  for (let i = 0; i < list.length; i++) {
    // A hole is `null` inside an array, as JSON.stringify of the whole list writes it.
    if (!(i in list)) { tasks[i] = "null"; ids[i] = undefined; if (hashes) hashes[i] = undefined; continue; }
    const task = list[i]!;
    const id = (task as Partial<Thread> | null)?.threadId;
    ids[i] = typeof id === "string" ? id : undefined;
    const at = find(task, i);
    if (reuse && at >= 0 && !(ids[i] !== undefined && reuse.named.has(ids[i]!))) {
      tasks[i] = prev!.tasks![at]!;
      if (hashes) hashes[i] = prev!.hashes![at];
      continue;
    }
    // An element that serializes to nothing (undefined, a function) is `null` inside an array.
    const text = JSON.stringify(persist.task(task)) ?? "null";
    if (same && at >= 0 && prev!.tasks![at] === text) {
      tasks[i] = prev!.tasks![at]!;
      if (hashes) hashes[i] = prev!.hashes![at];
    } else {
      tasks[i] = text;
      if (hashes) hashes[i] = undefined;
    }
  }
  const shell = JSON.stringify(persist.record(owner, TASKS_STAND_IN));
  const at = shell.indexOf(STAND_IN_TEXT);
  const objects = list.slice();
  if (at < 0 || shell.indexOf(STAND_IN_TEXT, at + 1) >= 0) {
    return { id: owner.id, head: JSON.stringify(persist.record(owner, list.map(persist.task))), tail: "", split: false, tasks, ids, objects, ...(hashes ? { hashes } : {}) };
  }
  return { id: owner.id, head: shell.slice(0, at), tail: shell.slice(at + STAND_IN_TEXT.length), split: true, tasks, ids, objects, ...(hashes ? { hashes } : {}) };
}

/** The record's hash: its own text and its threads' hashes, so a save that serialized one thread of an owner with
 * thousands hashes that thread and the list of hashes (32 bytes a thread), never the whole text again. */
export function ownerHash(owner: OwnerText): string {
  if (owner.hash !== undefined) return owner.hash;
  const digest = createHash("sha256");
  if (owner.tasks === undefined) digest.update("N\u0000").update(owner.head);
  else {
    const hashes = owner.hashes ??= [];
    for (let i = 0; i < owner.tasks.length; i++) hashes[i] ??= hash("sha256", owner.tasks[i]!, "base64");
    digest.update(owner.split ? "S\u0000" : "W\u0000").update(owner.head).update("\u0000").update(owner.tail).update("\u0000").update(hashes.join(""));
  }
  return (owner as { hash?: string }).hash = digest.digest("base64");
}

/** The identity of a file made of these owners' texts: a hash folded from the owners' hashes, in file order. Two
 * texts with the same identity are the same text (as far as sha256 goes); computing it after a save hashes only what that
 * save serialized. */
export function foldIdentity(owners: readonly OwnerText[]): string {
  const digest = createHash("sha256");
  digest.update(`${owners.length}\u0000`);
  for (const owner of owners) digest.update(ownerHash(owner));
  return digest.digest("hex");
}

/** The owners' texts of a file's text as read, by serializing each parsed record again: JSON.stringify of a record
 * parsed from JSON.stringify output gives the same bytes, so a file this server wrote gives the texts it was written
 * from; a hand-edited file gives texts (and an identity) nobody committed. Throws when the text is not a list. */
export function textsOfFile<O extends Owner<T>, T>(text: string, persist: OwnerPersistence<O, T>): OwnerText[] {
  const owners = JSON.parse(text) as unknown;
  if (!Array.isArray(owners)) throw new Error("not a list");
  return owners.map((owner) => serializeOwner(owner as O, persist));
}

/** The serialized owners of one file, kept from one write to the next. */
export class RegistryText<O extends Owner<T>, T> {
  private readonly persist: OwnerPersistence<O, T>;
  private readonly digest: ((owner: O) => string) | undefined;
  private owners: readonly O[] = [];
  private texts: OwnerText[] = [];
  private digests: (string | undefined)[] = [];
  private known = false;
  /** Owners named since the last write: the threads named, or true for the whole owner. */
  private readonly named = new Map<string, Set<string> | true>();
  /** On while rows are written beside the file: a thread serialized again keeps its old string when its text did not
   * change, so its hash and its row are not redone. */
  dedupe = false;

  constructor(persist: OwnerPersistence<O, T>, digest?: (owner: O) => string) {
    this.persist = persist;
    this.digest = digest;
  }

  /** `id`'s thread `threadId` changed, or (undefined) its record or any of its threads: the next narrowed text serializes
   * them again. A set with no threads (`record`) names the owner's own record only. */
  name(id: string, threadId?: string | readonly string[]): void {
    const was = this.named.get(id);
    if (was === true) return;
    if (threadId === undefined) { this.named.set(id, true); return; }
    const set = was ?? new Set<string>();
    if (typeof threadId === "string") set.add(threadId); else for (const one of threadId) set.add(one);
    this.named.set(id, set);
  }

  /** Whether a save since the last write named this owner (any of it) or this thread of it. */
  isNamed(id: string, threadId?: string): boolean {
    const named = this.named.get(id);
    return named === true || (named !== undefined && (threadId === undefined || named.has(threadId)));
  }

  forget(): void {
    this.known = false;
  }

  canNarrow(owners: readonly O[]): boolean {
    if (!this.known || owners.length !== this.owners.length) return false;
    for (let i = 0; i < owners.length; i++) if (owners[i] !== this.owners[i]) return false;
    return true;
  }

  /** The owners' texts as last written (after a commit); undefined when nothing is known. */
  written(): readonly OwnerText[] | undefined {
    return this.known ? this.texts : undefined;
  }

  /** JSON.stringify of the persisted list, byte for byte, and each owner's text. `narrow` (after canNarrow) serializes
   * only the named owners, and of each only its named threads; `commit` once the text is on disk makes it the last
   * write. */
  build(owners: readonly O[], narrow: boolean): { text: string; texts: OwnerText[]; commit: () => void } {
    const texts: OwnerText[] = [];
    const digests: (string | undefined)[] = [];
    const before = !narrow && this.dedupe ? new Map(this.texts.map((owner) => [owner.id, owner])) : undefined;
    for (let i = 0; i < owners.length; i++) {
      const owner = owners[i]!;
      digests[i] = this.digest?.(owner);
      if (!narrow) { texts[i] = serializeOwner(owner, this.persist, undefined, before?.get(owner.id)); continue; }
      const prev = this.texts[i]!, named = this.named.get(owner.id), moved = digests[i] !== this.digests[i];
      if (!named && !moved) texts[i] = prev;
      else if (named === true || moved) texts[i] = serializeOwner(owner, this.persist, undefined, this.dedupe ? prev : undefined);
      else texts[i] = serializeOwner(owner, this.persist, { prev, named: named! }, this.dedupe ? prev : undefined);
    }
    const named = [...this.named];
    return {
      text: fileText(texts),
      texts,
      commit: () => {
        this.owners = owners.slice();
        this.texts = texts;
        this.digests = digests;
        this.known = true;
        for (const [id, value] of named) if (this.named.get(id) === value) this.named.delete(id);
      },
    };
  }
}

/** Work that yields between small steps, run by a driver that gives it a few milliseconds a turn (registry-rows.ts). */
export type Sliced<T> = Generator<void, T, void>;

/** foldIdentity, hashing the threads that have no hash yet a few hundred at a time. */
export function* foldIdentitySliced(owners: readonly OwnerText[]): Sliced<string> {
  let since = 0;
  for (const owner of owners) {
    if (owner.hash !== undefined || owner.tasks === undefined) continue;
    const hashes = owner.hashes ??= [];
    for (let i = 0; i < owner.tasks.length; i++) {
      if (hashes[i] !== undefined) continue;
      hashes[i] = hash("sha256", owner.tasks[i]!, "base64");
      if (++since >= 200) { since = 0; yield; }
    }
  }
  return foldIdentity(owners);
}

/** One owner's text, as serializeOwner gives it with nothing to reuse, a few hundred threads at a time. `list` is a copy
 * of the owner's threads taken when the work began. */
export function* serializeOwnerSliced<O extends Owner<T>, T>(owner: O, persist: OwnerPersistence<O, T>): Sliced<OwnerText> {
  const list = owner.tasks;
  if (list == null) return serializeOwner(owner, persist);
  const objects = list.slice(), tasks: string[] = [], ids: (string | undefined)[] = [];
  for (let i = 0; i < objects.length; i++) {
    if (!(i in objects)) { tasks[i] = "null"; ids[i] = undefined; continue; }
    const id = (objects[i] as Partial<Thread> | null)?.threadId;
    ids[i] = typeof id === "string" ? id : undefined;
    tasks[i] = JSON.stringify(persist.task(objects[i]!)) ?? "null";
    if (i % 200 === 199) yield;
  }
  const shell = JSON.stringify(persist.record({ ...owner, tasks: objects } as O, TASKS_STAND_IN));
  const at = shell.indexOf(STAND_IN_TEXT);
  if (at < 0 || shell.indexOf(STAND_IN_TEXT, at + 1) >= 0) return { id: owner.id, head: JSON.stringify(persist.record({ ...owner, tasks: objects } as O, objects.map(persist.task))), tail: "", split: false, tasks, ids, objects };
  return { id: owner.id, head: shell.slice(0, at), tail: shell.slice(at + STAND_IN_TEXT.length), split: true, tasks, ids, objects };
}

const SCAN_STEP = 256 * 1024;

/**
 * The owners' texts of a file's text, as textsOfFile gives them for a file JSON.stringify wrote, without parsing the file
 * in one step: the text is split at its top-level records and at each record's top-level `tasks` list, a few hundred
 * kilobytes at a time, and each thread is parsed alone for its id. Each piece is a slice of the file's text. A file
 * written any other way (spaces, another key order) gives texts, and an identity, that this server never committed.
 * Throws when the text is not a JSON list.
 */
export function* scanFileTexts(text: string): Sliced<OwnerText[]> {
  const owners: OwnerText[] = [];
  let i = skipSpace(text, 0), done = 0;
  if (text[i] !== "[") throw new Error("not a list");
  i = skipSpace(text, i + 1);
  if (text[i] === "]") return owners;
  for (;;) {
    const start = i;
    let id = "", head = "", tail = "", tasks: string[] | undefined, ids: (string | undefined)[] | undefined, end: number;
    if (text[i] !== "{") end = skipValue(text, i);
    else {
      let at = skipSpace(text, i + 1), arrayOpen = -1, arrayClose = -1;
      if (text[at] === "}") at++;
      else for (;;) {
        const keyEnd = skipString(text, at), key = text.slice(at, keyEnd);
        at = skipSpace(text, keyEnd);
        if (text[at] !== ":") throw new Error("not JSON");
        at = skipSpace(text, at + 1);
        if (key === "\"tasks\"" && text[at] === "[" && arrayOpen < 0) {
          arrayOpen = at;
          tasks = []; ids = [];
          at = skipSpace(text, at + 1);
          if (text[at] === "]") arrayClose = at;
          else for (;;) {
            const valueEnd = skipValue(text, at), task = text.slice(at, valueEnd);
            tasks.push(task);
            let threadId: unknown;
            try { threadId = (JSON.parse(task) as { threadId?: unknown } | null)?.threadId; } catch { threadId = undefined; }
            ids.push(typeof threadId === "string" ? threadId : undefined);
            at = skipSpace(text, valueEnd);
            if (tasks.length % 200 === 0) yield;
            if (text[at] === ",") { at = skipSpace(text, at + 1); continue; }
            if (text[at] !== "]") throw new Error("not JSON");
            arrayClose = at;
            break;
          }
          at = arrayClose + 1;
        } else {
          const valueEnd = skipValue(text, at);
          if (key === "\"id\"" && text[at] === "\"") id = JSON.parse(text.slice(at, valueEnd)) as string;
          at = valueEnd;
        }
        at = skipSpace(text, at);
        if (text[at] === ",") { at = skipSpace(text, at + 1); continue; }
        if (text[at] !== "}") throw new Error("not JSON");
        at++;
        break;
      }
      end = at;
      if (arrayOpen >= 0) { head = text.slice(start, arrayOpen); tail = text.slice(arrayClose + 1, end); }
    }
    owners.push(tasks ? { id, head, tail, split: true, tasks, ids, objects: undefined } : { id, head: text.slice(start, end), tail: "", split: false, tasks: undefined, ids: undefined, objects: undefined });
    if (end - done >= SCAN_STEP) { done = end; yield; }
    i = skipSpace(text, end);
    if (text[i] === ",") { i = skipSpace(text, i + 1); continue; }
    if (text[i] !== "]") throw new Error("not JSON");
    return owners;
  }
}

function skipSpace(text: string, at: number): number {
  while (at < text.length) {
    const c = text.charCodeAt(at);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    at++;
  }
  return at;
}

/** The index just past the JSON string starting at `at`. */
function skipString(text: string, at: number): number {
  if (text[at] !== "\"") throw new Error("not JSON");
  let i = at + 1;
  for (;;) {
    const quote = text.indexOf("\"", i);
    if (quote < 0) throw new Error("not JSON");
    let slashes = 0;
    for (let j = quote - 1; j > at && text.charCodeAt(j) === 92; j--) slashes++;
    if (slashes % 2 === 0) return quote + 1;
    i = quote + 1;
  }
}

/** The index just past the JSON value starting at `at`. */
function skipValue(text: string, at: number): number {
  const c = text[at];
  if (c === "\"") return skipString(text, at);
  if (c !== "{" && c !== "[") {
    let i = at;
    while (i < text.length && !",]} \t\n\r".includes(text[i]!)) i++;
    if (i === at) throw new Error("not JSON");
    return i;
  }
  let depth = 0, i = at;
  for (;;) {
    const ch = text[i];
    if (ch === undefined) throw new Error("not JSON");
    if (ch === "\"") { i = skipString(text, i); continue; }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
}
