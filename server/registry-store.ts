// Where the Store keeps its bots, rooms and their threads. The Store says what changed (one thread, one owner's record,
// an owner gone, the whole list) and how soon it must be on disk; the registry decides how to write that. Today's one
// layout keeps everything in bots.json and groups.json, each rewritten whole for any change: temp file, fsync, rename,
// owner-only, skipped when the text is unchanged. A layout that keeps threads as rows can write one row where this one
// writes a whole file, behind the same calls.
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { OwnedFile } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { botSafetyDigest } from "./bot-safety-digest.ts";
import { RegistryText, type OwnerPersistence, type OwnerText } from "./bots-text.ts";
import { rosterRecordOk } from "./registry-stop.ts";
import { batchSaves, saveLater, saveSoon, supersedeLaterSave } from "./save-batch.ts";
import type { BotRecord, GroupRecord, TaskRecord } from "./store.ts";

export const BOTS_FILE = join(DATA_DIR, "bots.json");
export const GROUPS_FILE = join(DATA_DIR, "groups.json");

export type RegistryOwner = { kind: "bot" | "group"; id: string };

/**
 * How soon a change must be on disk:
 * - "now": before the call returns, synced. Creates, deletions, permissions, anything a person asked for; a failure
 *   throws, so the caller can put memory back (server/registry-save.ts commitRegistryChange).
 * - "pass": when the running batch ends (`batch`, server/save-batch.ts batchSaves), at once outside one. A turn's
 *   bookkeeping that must survive a crash: an engine session, which engine has the thread, what was handed to it.
 * - "later": within SAVE_LATER_MAX_MS (server/save-batch.ts saveLater). Only what server/registry-save.ts
 *   DEFERRABLE_FIELDS allows, and a thread's usage: harmless to lose in a crash. Bots only: nothing of a room waits,
 *   and no room save supersedes a waiting write, so the types refuse "later" for a room.
 */
export type RegistryDurability = "now" | "pass" | "later";

export interface RegistryStore {
  /** The saved bots as parsed; throws when nothing readable is saved, which must never read as "every bot was deleted". */
  loadBots(): BotRecord[];
  /** The saved rooms as parsed; throws when nothing readable is saved. */
  loadGroups(): GroupRecord[];
  /** Every bot and its threads as `bots` holds them, synced before it returns. `bots` may be a list that is not live
   * yet (saved first, so a failure leaves memory alone); `current` says it is the live list, holding every change. */
  writeBots(bots: readonly BotRecord[], current: boolean): void;
  /** Every room and its threads as `groups` holds them, synced before it returns. */
  writeGroups(groups: readonly GroupRecord[]): void;
  /**
   * One owner's thread changed (`threadId`), or its record or any of its threads (undefined). `write` is the Store's
   * own save of the whole list (what rollback and tests hook); it runs when `durability` says, and it throws for "now".
   * A row layout narrows that save to the one thread; this one writes the whole file.
   */
  upsertThread(owner: RegistryOwner & { kind: "bot" }, threadId: string | undefined, durability: RegistryDurability, write: () => void): void;
  upsertThread(owner: RegistryOwner & { kind: "group" }, threadId: string | undefined, durability: Exclude<RegistryDurability, "later">, write: () => void): void;
  /** `upsertThread` for several threads of one owner: `threadIds` names every thread whose record changed (empty: only
   * the owner's own record; undefined: its record or any of its threads). The owner's own record is always written
   * too, whatever ids are given: a thread change often changes it (the active thread's fields are copied into it). */
  upsertThreads(owner: RegistryOwner & { kind: "bot" }, threadIds: readonly string[] | undefined, durability: RegistryDurability, write: () => void): void;
  upsertThreads(owner: RegistryOwner & { kind: "group" }, threadIds: readonly string[] | undefined, durability: Exclude<RegistryDurability, "later">, write: () => void): void;
  /** An owner's record or one of its threads (`threadId`; undefined: any of them) changed in place with no save of its
   * own: it goes with the next save. */
  changedInPlace(owner: RegistryOwner, threadId?: string): void;
  /** These threads of one owner leave the registry, and the owner's record may change with them (a new active thread);
   * `write` saves the list without them, synced, before it returns. Called inside message-db's deleteThreads, as its
   * `beforeCommit`, so the transcripts stay unless this succeeds. A thread the deletion adds (deleteTasks opens a fresh
   * one when nothing open is left) is not in `threadIds`: it is named with changedInPlace before `write` runs, and a
   * layout that writes rows must write it in the same commit. */
  deleteThreads(owner: RegistryOwner, threadIds: readonly string[], write: () => void): void;
  /** An owner and all its threads leave the registry; `write` saves the list without it, synced, before it returns. */
  deleteOwner(owner: RegistryOwner, write: () => void): void;
  /** Saves asked for with "pass" while `run` runs are written once when it returns: one transaction in a row layout. */
  batch<T>(run: () => T): T;
  /** Lets go of anything the layout holds open (the maintenance flush, shutdown); the next call opens it again. */
  close(): void;
}

/** Owner-only (0600): the registries hold souls, project paths and per-bot settings. Best effort; Windows has no POSIX mode bits. */
function tightenRegistryFile(file: string): void {
  if (process.platform === "win32") return;
  try {
    if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
  } catch {
  }
}

export function persistedPin<T extends { pinned?: boolean }>(task: T): T {
  if (task.pinned === true) return task;
  if (!("pinned" in task)) return task;
  const { pinned: _pinned, ...rest } = task;
  return rest as T;
}

/** What bots.json holds of one thread: its live state (busy, activity, a turn's start) is never saved. */
export const persistedTask = ({ busy: _taskBusy, activity: _taskActivity, turnStartedAt: _taskTurnStarted, ...task }: TaskRecord) => persistedPin(task);

/** What bots.json holds of one bot, with `tasks` as given in its place (left out when the bot has none). */
const persistedRecord = <T,>({ busy: _busy, activity: _activity, ...bot }: BotRecord, tasks: T) => ({ ...bot, tasks: bot.tasks == null ? undefined : tasks });

export const BOT_PERSISTENCE: OwnerPersistence<BotRecord, TaskRecord> = { record: persistedRecord, task: persistedTask };

/** What bots.json holds of one bot: live state (busy, activity, a turn's start) is never saved. */
export const persistedBot = (bot: BotRecord) => persistedRecord(bot, bot.tasks?.map(persistedTask));

export const persistedBots = (bots: readonly BotRecord[]) => bots.map(persistedBot);

/** Set to 1, every save of bots.json serializes every bot. */
export const BOTS_FULL_SAVE_ENV = "OMB_BOTS_FULL_SAVE";
/** Set to 1 (fixture servers), a narrowed save that differs from the whole serialization throws. */
export const BOTS_SAVE_CHECK_ENV = "OMB_BOTS_SAVE_CHECK";
/** The waiting whole pass after a narrowed save has its own key: a whole write of the live list supersedes the waiting
 * writes of BOTS_FILE, and is that pass's job too. */
const WHOLE_PASS = `${BOTS_FILE}:whole`;

/** What groups.json holds of one room, with `tasks` as given in its place when it has a list: a room's running turn is
 * never saved. */
const persistedRoom = ({ busyBotId: _busyBotId, turnStartedAt: _turnStartedAt, ...g }: GroupRecord, tasks: unknown) => (g.tasks ? { ...g, tasks } : g);

export const ROOM_PERSISTENCE: OwnerPersistence<GroupRecord, NonNullable<GroupRecord["tasks"]>[number]> = { record: persistedRoom, task: (task) => persistedPin(task) };

/** What groups.json holds: a room's running turn is never saved. */
export const persistedGroups = (groups: readonly GroupRecord[]) => groups.map((g) => persistedRoom(g, g.tasks?.map((task) => persistedPin(task))));

/** A roster file holds a list of records, each with its id (a room also with its memberIds). Valid JSON of any other
 * shape (an object, null, a list holding null or a record with no id) is unreadable in the same way corrupt JSON is:
 * it throws before the text
 * counts as loaded, so the Store starts empty with nothing loaded instead of crashing on it at every restart. */
function rosterList<T>(text: string, file: string, room: boolean): T[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed) || parsed.some((entry) => !rosterRecordOk(entry, room))) {
    console.warn(`store: ${file} does not hold a list of records; starting with an empty roster and refusing to overwrite the file`);
    throw new Error(`${file} does not hold a list of records`);
  }
  return parsed as T[];
}

/** Today's layout: bots.json and groups.json, each the whole list with its threads. */
export class JsonRegistry implements RegistryStore {
  private readonly botsFile = new OwnedFile(BOTS_FILE, { mode: 0o600 });
  private readonly groupsFile = new OwnedFile(GROUPS_FILE, { mode: 0o600 });
  protected readonly botsText = new RegistryText(BOT_PERSISTENCE, botSafetyDigest);
  protected readonly roomsText = new RegistryText(ROOM_PERSISTENCE);
  private readonly narrows = process.env[BOTS_FULL_SAVE_ENV] !== "1";
  /** In tests and fixture servers, every narrowed text is compared with the whole serialization, so a path that changes
   * a bot or a thread its save does not name fails there instead of waiting for the next whole pass. */
  private readonly checksNarrowing = process.env.VITEST !== undefined || process.env[BOTS_SAVE_CHECK_ENV] === "1";
  private narrowing = false;
  /** A narrowed text was written since the last whole one. */
  private narrowedSinceWhole = false;
  /** The texts read at load, until the first write of each file replaces them. */
  protected loaded: { bots?: string; groups?: string } = {};
  /** A file that was there at load and could not be read: no save may replace it, or the records in it that a repair
   * could still recover are lost. A missing file is a new place, not unreadable, and stays writable. */
  private readonly unreadable = { bots: false, groups: false };

  /** Whether an owner missing from memory was deleted: false only while the file is unreadable, when memory holds
   * an empty fallback instead of the roster. A missing file is an empty roster, and counts. */
  rosterAuthoritative(file: "bots" | "groups"): boolean {
    return !this.unreadable[file];
  }

  private readRoster<T>(file: "bots" | "groups", path: string, name: string, owned: OwnedFile, remember: (text: string) => void): T[] {
    try {
      const text = readFileSync(path, "utf8"), list = rosterList<T>(text, name, file === "groups");
      owned.loaded(text);
      remember(text);
      this.unreadable[file] = false;
      return list;
    } catch (error) {
      this.unreadable[file] = (error as NodeJS.ErrnoException).code !== "ENOENT";
      throw error;
    }
  }

  private refuseUnreadable(file: "bots" | "groups", name: string): void {
    if (this.unreadable[file]) throw new Error(`${name} could not be read at startup, so it will not be overwritten; repair or restore it and restart`);
  }

  loadBots(): BotRecord[] {
    tightenRegistryFile(BOTS_FILE);
    supersedeLaterSave(BOTS_FILE); // the file is read afresh, so a write still waiting has nothing left to add
    supersedeLaterSave(WHOLE_PASS);
    return this.readRoster<BotRecord>("bots", BOTS_FILE, "bots.json", this.botsFile, (text) => { this.loaded.bots = text; });
  }

  loadGroups(): GroupRecord[] {
    tightenRegistryFile(GROUPS_FILE);
    return this.readRoster<GroupRecord>("groups", GROUPS_FILE, "groups.json", this.groupsFile, (text) => { this.loaded.groups = text; });
  }

  writeBots(bots: readonly BotRecord[], current: boolean): void {
    this.refuseUnreadable("bots", "bots.json");
    const narrow = this.narrowing && current && this.botsText.canNarrow(bots);
    this.narrowing = false; // one narrowed write per request; any other save made during it (by a listener) is whole
    const { text, texts, commit } = this.botsText.build(bots, narrow);
    if (narrow && this.checksNarrowing) assertNarrowed(text, bots);
    try {
      this.botsFile.write(text);
    } catch (error) {
      this.botsText.forget();
      throw error;
    }
    if (current) {
      commit();
      supersedeLaterSave(BOTS_FILE);
      this.narrowedSinceWhole = narrow;
      if (!narrow) supersedeLaterSave(WHOLE_PASS);
    } else this.botsText.forget();
    this.loaded.bots = undefined;
    this.written("bots", texts);
  }

  writeGroups(groups: readonly GroupRecord[]): void {
    this.refuseUnreadable("groups", "groups.json");
    const { text, texts, commit } = this.roomsText.build(groups, false);
    this.groupsFile.write(text);
    commit();
    this.loaded.groups = undefined;
    this.written("groups", texts);
  }

  /** The file now holds these owners' texts (written, or unchanged and skipped): what a layout that keeps rows beside
   * the files writes them from. Nothing here. */
  protected written(_file: "bots" | "groups", _owners: readonly OwnerText[]): void {}

  upsertThread(owner: RegistryOwner, threadId: string | undefined, durability: RegistryDurability, write: () => void): void {
    this.name(owner, threadId);
    this.save(owner, durability, write);
  }

  /** Names what changed; a narrowed text serializes those threads (or the whole bot, when no thread is given) again. */
  protected name(owner: RegistryOwner, threadId: string | readonly string[] | undefined): void {
    // A waiting "later" write is superseded by the next narrowed one, so it must hold this owner.
    if (owner.kind === "bot") this.botsText.name(owner.id, threadId);
  }

  private save(owner: RegistryOwner, durability: RegistryDurability, write: () => void): void {
    // A "later" write is already one per moment however many changes wait; it stays whole, so nothing it queues can miss
    // the flush at exit.
    if (owner.kind === "bot" && this.narrows && durability !== "later") {
      const whole = write;
      write = () => this.narrowed(whole);
    }
    if (durability === "pass") saveSoon(owner.kind === "bot" ? this.botsFile : this.groupsFile, write);
    else if (durability === "later") saveLater(BOTS_FILE, write); // bots only (see RegistryDurability)
    else write();
  }

  /** Runs the Store's save of the whole list serializing only the bots (and of each, the threads) named since the last
   * write, then queues a whole pass for what was changed in place that no save named. */
  private narrowed(write: () => void): void {
    this.narrowing = true;
    try {
      write();
    } finally {
      this.narrowing = false;
    }
    if (this.narrowedSinceWhole) saveLater(WHOLE_PASS, write);
  }

  upsertThreads(owner: RegistryOwner, threadIds: readonly string[] | undefined, durability: RegistryDurability, write: () => void): void {
    this.name(owner, threadIds);
    this.save(owner, durability, write);
  }

  changedInPlace(owner: RegistryOwner, threadId?: string): void {
    this.name(owner, threadId);
  }

  /** The list without the threads, written now and narrowed to their owner's record (its other threads are unchanged),
   * as any other change of it is. A thread the deletion opens is named on its own (changedInPlace). */
  deleteThreads(owner: RegistryOwner, _threadIds: readonly string[], write: () => void): void {
    this.upsertThreads(owner, [], "now", write);
  }

  deleteOwner(_owner: RegistryOwner, write: () => void): void {
    write();
  }

  batch<T>(run: () => T): T {
    return batchSaves(run);
  }

  /** Nothing is held open between writes. */
  close(): void {}
}

function assertNarrowed(text: string, bots: readonly BotRecord[]): void {
  if (text === JSON.stringify(persistedBots(bots))) return;
  const stale = bots.filter((bot) => !text.includes(JSON.stringify(persistedBot(bot)))).map((bot) => bot.id);
  throw new Error(`a narrowed save of bots.json left out a change to ${stale.join(", ")}: name its owner (and the thread that changed), or save it whole`);
}
