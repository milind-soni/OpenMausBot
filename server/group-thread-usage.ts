import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { GroupThreadUsage } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";

type Row = { at: string; threadId: string; botId: string; botName?: string; input: number; output: number; cachedInput?: number; costUsd?: number | null; turnId?: string };
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const valid = (row: Partial<Row> | null): row is Row => Boolean(row && typeof row.threadId === "string" && typeof row.botId === "string" && typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) && finite(row.input) && finite(row.output));
const turnIdOf = (row: Row): string | undefined => (typeof row.turnId === "string" && row.turnId ? row.turnId : undefined);

/** `firstTurnId`/`continuationTurnId`: the turns of the first and the last row read, which keep a turn the ledger wrote as
 * a row per model one turn across reads; `lastTurnId`: the turn `lastTurn` describes, picked by timestamp. `firstTurn`:
 * what the first turn's rows add up to, kept apart from `lastTurn`, which a later turn can win. Rows from before traces
 * carry no id and each count as a turn. */
type Turn = { input: number; output: number; cachedInput?: number; costUsd: number | null };
type Summary = { usage: GroupThreadUsage; lastAt: number; firstTurnId?: string; firstTurn?: Turn & { at: number }; continuationTurnId?: string; lastTurnId?: string };
const addTo = (turn: Turn, more: Turn) => {
  turn.input += more.input; turn.output += more.output;
  if (more.cachedInput === undefined || turn.cachedInput === undefined) delete turn.cachedInput;
  else turn.cachedInput += more.cachedInput;
  turn.costUsd = more.costUsd === null ? turn.costUsd : (turn.costUsd ?? 0) + more.costUsd;
};
function addRow(totals: Map<string, Summary>, row: Row) {
  const turnId = turnIdOf(row);
  const summary = totals.get(row.threadId) ?? { usage: { input: 0, output: 0, costUsd: null, turns: 0, cachedInput: 0 }, lastAt: -Infinity, firstTurnId: turnId };
  const total = summary.usage;
  const input = Math.trunc(row.input), output = Math.trunc(row.output);
  const cached = finite(row.cachedInput) ? Math.min(input, Math.trunc(row.cachedInput)) : undefined;
  const sameTurn = turnId !== undefined && turnId === summary.continuationTurnId;
  total.input += input; total.output += output; if (!sameTurn) total.turns++;
  if (cached === undefined) delete total.cachedInput;
  else if (total.cachedInput !== undefined) total.cachedInput += cached;
  if (finite(row.costUsd)) total.costUsd = (total.costUsd ?? 0) + row.costUsd;
  const at = Date.parse(row.at);
  const rowTurn: Turn = { input, output, ...(cached === undefined ? {} : { cachedInput: cached }), costUsd: finite(row.costUsd) ? row.costUsd : null };
  const turn = total.lastTurn;
  if (turnId !== undefined && turnId === summary.lastTurnId && turn) {
    addTo(turn, rowTurn);
    if (at > summary.lastAt) summary.lastAt = at;
  } else if (at >= summary.lastAt) {
    summary.lastAt = at;
    summary.lastTurnId = turnId;
    total.lastTurn = { ...rowTurn };
    total.lastSpeaker = { botId: row.botId, name: typeof row.botName === "string" && row.botName ? row.botName : row.botId };
  }
  if (turnId !== undefined && turnId === summary.firstTurnId) {
    const first = summary.firstTurn;
    if (first) { addTo(first, rowTurn); if (at > first.at) first.at = at; }
    else summary.firstTurn = { ...rowTurn, at };
  }
  summary.continuationTurnId = turnId;
  totals.set(row.threadId, summary);
}

/** Adds `part`, rows that came after `total`'s, into `total`: the same sums and last turn as adding its rows one by one. */
function combine(total: Summary, part: Summary) {
  const continues = part.firstTurnId !== undefined && part.firstTurnId === total.continuationTurnId;
  const sameLast = part.lastTurnId !== undefined && part.lastTurnId === total.lastTurnId && total.usage.lastTurn && part.usage.lastTurn;
  total.usage.input += part.usage.input;
  total.usage.output += part.usage.output;
  total.usage.turns += part.usage.turns - (continues ? 1 : 0);
  if (total.usage.cachedInput === undefined || part.usage.cachedInput === undefined) delete total.usage.cachedInput;
  else total.usage.cachedInput += part.usage.cachedInput;
  if (part.usage.costUsd !== null) total.usage.costUsd = (total.usage.costUsd ?? 0) + part.usage.costUsd;
  if (sameLast) {
    addTo(total.usage.lastTurn!, part.usage.lastTurn!);
    if (part.lastAt > total.lastAt) total.lastAt = part.lastAt;
  } else {
    const first = part.firstTurn, carried = first && part.firstTurnId === total.lastTurnId ? total.usage.lastTurn : undefined;
    if (first && carried) { addTo(carried, first); if (first.at > total.lastAt) total.lastAt = first.at; }
    if (part.lastAt >= total.lastAt) {
      total.lastAt = part.lastAt;
      total.lastTurnId = part.lastTurnId;
      total.usage.lastTurn = part.usage.lastTurn;
      total.usage.lastSpeaker = part.usage.lastSpeaker;
    }
  }
  total.continuationTurnId = part.continuationTurnId;
}

/** `totals` followed by `later`, leaving both as they were. */
function followedBy(totals: Map<string, Summary>, later: Map<string, Summary>): Map<string, Summary> {
  if (!later.size) return totals;
  const next = new Map(totals);
  for (const [threadId, part] of later) {
    const total = next.get(threadId);
    if (!total) { next.set(threadId, part); continue; }
    const copy = structuredClone(total);
    combine(copy, part);
    next.set(threadId, copy);
  }
  return next;
}

/** A month file as far as it was read: its rows through the last newline are in `totals`; a last line with no newline
 * yet is `fragment`, read again with what follows it. The ledger only appends (usage-ledger.ts): a file that shrank, has
 * another inode or other bytes just before `offset` (`tail`) is read whole again. */
type FileState = { stamp: string; ino: number; offset: number; tail: Buffer; totals: Map<string, Summary>; fragment: Map<string, Summary> };
const TAIL_BYTES = 64;

function parseRows(bytes: Buffer): { totals: Map<string, Summary>; consumed: number; fragment: Map<string, Summary> } {
  const end = bytes.lastIndexOf(10) + 1;
  const totals = new Map<string, Summary>(), fragment = new Map<string, Summary>();
  for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) {
    try { const row = JSON.parse(line); if (valid(row)) addRow(totals, row); } catch {}
  }
  try { const row = JSON.parse(bytes.subarray(end).toString("utf8")); if (valid(row)) addRow(fragment, row); } catch {}
  return { totals, consumed: end, fragment };
}

function readRange(file: string, from: number, to: number): Buffer {
  const fd = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(Math.max(0, to - from));
    let at = 0;
    while (at < bytes.length) { const read = readSync(fd, bytes, at, bytes.length - at, from + at); if (!read) break; at += read; }
    return bytes.subarray(0, at);
  } finally { closeSync(fd); }
}

const tailOf = (bytes: Buffer, end: number) => Buffer.from(bytes.subarray(Math.max(0, end - TAIL_BYTES), end));

/** The file read on from where `entry` stopped when it only grew past it; otherwise read whole (`whole`). `moved`: read on. */
function readMonth(file: string, stat: Stats, stamp: string, entry: FileState | undefined): FileState & { whole?: true; moved?: true } {
  if (entry && entry.ino === stat.ino && stat.size >= entry.offset) {
    const from = entry.offset - entry.tail.length;
    const bytes = readRange(file, from, stat.size);
    if (bytes.subarray(0, entry.tail.length).equals(entry.tail)) {
      const { totals, consumed, fragment } = parseRows(bytes.subarray(entry.tail.length));
      return { stamp, ino: stat.ino, offset: entry.offset + consumed, tail: consumed ? tailOf(bytes, entry.tail.length + consumed) : entry.tail,
        totals: followedBy(entry.totals, totals), fragment, ...(consumed ? { moved: true as const } : {}) };
    }
  }
  const bytes = readFileSync(file);
  const { totals, consumed, fragment } = parseRows(bytes);
  return { stamp, ino: stat.ino, offset: consumed, tail: tailOf(bytes, consumed), totals, fragment, whole: true };
}

/** In the data folder: each month file's totals as far as it was read, so a start reads on from there. */
export const ROOM_USAGE_FILE = "room-usage.json";
/** A month read on from its saved place is saved again at most this often; one read whole is saved at once. */
export const ROOM_USAGE_SAVE_MS = 5 * 60_000;
type Saved = { v: 1; files: Array<{ name: string; ino: number; offset: number; tail: string; totals: Array<[string, Summary]> }> };

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const savedSummary = (value: unknown): value is [string, Summary] => {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string") return false;
  const summary = value[1] as Partial<Summary> | null;
  return Boolean(summary && typeof summary.lastAt === "number" && summary.usage && count(summary.usage.input) && count(summary.usage.output) && count(summary.usage.turns));
};

/** Anything but a whole, well-formed file is no saved state: every month is then read whole. */
function loadSaved(file: string): Map<string, FileState> {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Saved;
    if (saved?.v !== 1 || !Array.isArray(saved.files)) return new Map();
    if (!saved.files.every((one) => typeof one?.name === "string" && count(one.ino) && count(one.offset) && typeof one.tail === "string" && Array.isArray(one.totals) && one.totals.every(savedSummary))) return new Map();
    return new Map(saved.files.map((one) => [one.name, { stamp: "", ino: one.ino, offset: one.offset, tail: Buffer.from(one.tail, "base64"), totals: new Map(one.totals), fragment: new Map() }]));
  } catch { return new Map(); }
}

function save(file: string, files: ReadonlyMap<string, FileState>): void {
  const saved: Saved = { v: 1, files: [...files].map(([name, entry]) => ({ name, ino: entry.ino, offset: entry.offset, tail: entry.tail.toString("base64"), totals: [...entry.totals] })) };
  try { writeFileAtomic(file, JSON.stringify(saved), { mode: 0o600, durable: false }); } catch {}
}

export class GroupUsageReader {
  private files = new Map<string, FileState>();
  private signature = "";
  private loaded = false;
  private totals = new Map<string, GroupThreadUsage>();
  private dataDir: string;
  private hasRooms: () => boolean;
  private saveAfterMs: number;
  private saving: ReturnType<typeof setTimeout> | null = null;
  /** Nothing is read while `hasRooms` says there are none: only a room's conversation shows these totals. */
  constructor(dataDir: string, hasRooms: () => boolean = () => true, saveAfterMs = ROOM_USAGE_SAVE_MS) {
    this.dataDir = dataDir; this.hasRooms = hasRooms; this.saveAfterMs = saveAfterMs;
  }

  private save(soon: boolean): void {
    if (soon && this.saveAfterMs > 0) {
      this.saving ??= setTimeout(() => { this.saving = null; save(join(this.dataDir, ROOM_USAGE_FILE), this.files); }, this.saveAfterMs);
      this.saving.unref?.();
      return;
    }
    if (this.saving) clearTimeout(this.saving);
    this.saving = null;
    save(join(this.dataDir, ROOM_USAGE_FILE), this.files);
  }

  refresh(): void {
    if (!this.hasRooms()) return;
    if (!this.loaded) this.files = loadSaved(join(this.dataDir, ROOM_USAGE_FILE));
    this.loaded = true;
    const dir = join(this.dataDir, "usage");
    let names: string[];
    try { names = readdirSync(dir).filter(name => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      names = [];
    }
    const files = names.map(name => {
      const stat = statSync(join(dir, name));
      return { name, stat, stamp: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}` };
    });
    const signature = JSON.stringify(files.map(({ name, stamp }) => ({ name, stamp })));
    if (signature !== this.signature) {
      const next = new Map<string, FileState>();
      let readWhole = false, moved = false;
      for (const { name, stat, stamp } of files) {
        let entry = this.files.get(name);
        if (entry?.stamp !== stamp) {
          const { whole, moved: readOn, ...read } = readMonth(join(dir, name), stat, stamp, entry);
          entry = read;
          readWhole ||= Boolean(whole);
          moved ||= Boolean(readOn);
        }
        next.set(name, entry);
      }
      const summaries = new Map<string, Summary>();
      for (const entry of next.values()) {
        for (const [threadId, part] of followedBy(entry.totals, entry.fragment)) {
          const total = summaries.get(threadId);
          if (!total) summaries.set(threadId, structuredClone(part));
          else combine(total, part);
        }
      }
      const totals = new Map([...summaries].map(([id, value]) => [id, value.usage]));
      this.files = next;
      this.totals = totals;
      this.signature = signature;
      if (readWhole || moved) this.save(!readWhole);
    }
  }

  forThread(threadId: string): GroupThreadUsage | undefined {
    if (!this.loaded) this.refresh();
    const usage = this.totals.get(threadId);
    return usage ? structuredClone(usage) : undefined;
  }
}
