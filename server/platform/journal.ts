import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Change, Run, Scope, Status } from "../../packages/mausbot-sdk/src/index.ts";
import type { FailureCode } from "./failure.ts";

export type Entry = {
  run: Run;
  thread?: string;
  messageId?: string;
  /** Why this chat run failed. Kept beside the run, not in it, so only a reader that may see it is given it. */
  failure?: FailureCode;
  signalKey?: string;
  finished?: { key: string; receipt: string; outcome: string }[];
  claimKey?: string;
  reviewAfterFinish?: boolean;
};

const KIND = "json_extract(data,'$.run.kind')";
/** Up to this many runs of a user are looked up one by one. With more, going through everyone's in order finds theirs sooner. */
const FEW_RUNS = 1_000;

/** What an installation keeps: this many runs, and this many that aren't finished. */
export const RUNS_KEPT = 20_000, RUNS_OPEN = 250;
const DAY_MS = 86_400_000;
/** A finished run stays at least this long: until then its idempotency key gives back that run and never starts a second one. */
const KEPT_AT_LEAST_MS = DAY_MS;
const KEPT_AT_MOST_MS = 30 * DAY_MS;
/** At most this many of either kind are cleared for one new run, because the whole server waits meanwhile. */
const CLEARED_AT_ONCE = 20;

const FINISHED: Record<Status, boolean> = {
  starting: false, running: false, operator_required: false, waiting: false, review: false, approved: false, executing: false,
  completed: true, failed: true, rejected: true, expired: true, cancelled: true,
};
const states = (finished: boolean) => "('" + Object.entries(FINISHED).filter(([, over]) => over === finished).map(([state]) => state).join("','") + "')";
const OVER = states(true), OPEN = states(false);
/** An installation's runs that may be cleared: finished, and none that an unfinished one goes on from. When that one never starts,
 * its sender names the same `parentId` or `sourceRunId` again. */
const CLEARABLE = "FROM runs INDEXED BY recent WHERE id NOT IN (SELECT coalesce(parent,json_extract(data,'$.run.delegation.sourceRunId'),'')" +
  " FROM runs INDEXED BY active WHERE installation=? AND state IN " + OPEN + ") AND state IN " + OVER + " AND installation=?";

export function openJournal(home: string, notify: (installation: string, run: Run) => void) {
  const directory = join(home, "platform-v1");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "runs.db");
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid platform storage");
  closeSync(openSync(file, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600));
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA busy_timeout=1000;');
  db.exec('CREATE TABLE IF NOT EXISTS bindings (bot TEXT PRIMARY KEY, tenant TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS installations (id TEXT PRIMARY KEY, bot TEXT UNIQUE NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS peers (sender TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,' +
    ' recipient TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE, PRIMARY KEY(recipient,sender));' +
    'CREATE INDEX IF NOT EXISTS senders ON peers(sender);' +
    'CREATE TABLE IF NOT EXISTS protection (installation TEXT PRIMARY KEY REFERENCES installations(id) ON DELETE CASCADE,' +
    ' generation TEXT NOT NULL, held INTEGER NOT NULL DEFAULT 0, backupAt INTEGER);' +
    'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, installation TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,' +
    ' subject TEXT NOT NULL, resource TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,' +
    ' updated INTEGER NOT NULL, parent TEXT UNIQUE, data TEXT NOT NULL, UNIQUE(installation,subject,resource,request));' +
    'CREATE INDEX IF NOT EXISTS recent ON runs(installation,updated);' +
    'CREATE INDEX IF NOT EXISTS active ON runs(installation,state);' +
    'CREATE TABLE IF NOT EXISTS changes (cursor INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,' +
    ' installation TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS feed ON changes(installation,cursor);' +
    'CREATE INDEX IF NOT EXISTS by_run ON changes(runId);');
  // For `activity` alone, and the first time it reads every run. Without it (a full disk, a file in use) the list is only slower.
  try { db.exec(`CREATE INDEX IF NOT EXISTS answered ON runs(installation,updated,state,${KIND}) WHERE state IN ('completed','failed')`); }
  catch { console.error("Could not index the platform journal"); }

  function commit(write: () => void) {
    db.exec("BEGIN IMMEDIATE");
    try { write(); db.exec("COMMIT"); }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  function record(installation: string, run: Run) {
    db.prepare("INSERT INTO changes(runId,installation,status,at) VALUES (?,?,?,?)")
      .run(run.id, installation, run.status, run.updatedAt);
  }

  const stored = (installation: string) => Number(db.prepare("SELECT count(*) n FROM runs WHERE installation=?").get(installation)?.n);

  /** Clears runs that last changed by `until`, the oldest first. */
  function clear(installation: string, until: number, most: number) {
    db.prepare("DELETE FROM runs WHERE rowid IN (SELECT rowid " + CLEARABLE + " AND updated<=? ORDER BY updated,rowid LIMIT ?)").run(installation, installation, until, most);
  }

  const decode = (row: { data: unknown }) => JSON.parse(String(row.data)) as Entry;
  const scopeQuery = (scope?: Scope) => scope ? " AND r.subject=? AND r.resource=?" : "";
  const args = (scope?: Scope) => scope ? [scope.subject, scope.resource] : [];
  const hasFewRuns = (installation: string, scope: Scope) =>
    !db.prepare("SELECT 1 FROM runs r WHERE installation=?" + scopeQuery(scope) + " LIMIT 1 OFFSET ?").get(installation, ...args(scope), FEW_RUNS);
  return {
    close: () => db.close(),
    binding(bot: string) { return db.prepare("SELECT tenant FROM bindings WHERE bot=?").get(bot)?.tenant; },
    exists: (bot: string, id: string) => !!db.prepare("SELECT 1 FROM installations WHERE id=? AND bot=?").get(id, bot),
    botFor(id: string) {
      return db.prepare("SELECT bot FROM installations WHERE id=?").get(id)?.bot as string | undefined;
    },
    senders(recipient: string) {
      return db.prepare("SELECT sender FROM peers WHERE recipient=? ORDER BY sender").all(recipient).map(row => String(row.sender));
    },
    setSenders(recipient: string, senders: string[]) {
      commit(() => {
        db.prepare("DELETE FROM peers WHERE recipient=?").run(recipient);
        const add = db.prepare("INSERT INTO peers VALUES (?,?)");
        for (const sender of new Set(senders)) add.run(sender, recipient);
      });
    },
    protection(installation: string) {
      return db.prepare("SELECT generation,held,backupAt FROM protection WHERE installation=?").get(installation);
    },
    activate(bot: string, installation: string, generation: string, tenantHash?: string) {
      commit(() => {
        if (tenantHash) db.prepare("INSERT OR IGNORE INTO bindings VALUES (?,?)").run(bot, tenantHash);
        db.prepare("INSERT INTO installations VALUES (?,?) ON CONFLICT(id) DO NOTHING").run(installation, bot);
        db.prepare("DELETE FROM peers WHERE sender=? OR recipient=?").run(installation, installation);
        db.prepare("INSERT INTO protection (installation,generation) VALUES (?,?) ON CONFLICT(installation) DO UPDATE SET generation=excluded.generation,held=0")
          .run(installation, generation);
      });
    },
    summary(installation: string, at: number) {
      const rows = db.prepare("SELECT state,count(*) n,min(updated) oldest FROM runs WHERE installation=? GROUP BY state").all(installation);
      const counts = Object.fromEntries(rows.map(row => [String(row.state), Number(row.n)]));
      const age = (state: Status) => Math.max(0, at - Number(rows.find(row => row.state === state)?.oldest ?? at));
      const failed = db.prepare("SELECT count(*) n FROM runs WHERE installation=? AND state='failed' AND updated>=?").get(installation, at - 3600000);
      const lastDay = db.prepare("SELECT count(*) n FROM runs WHERE installation=? AND updated>?").get(installation, at - KEPT_AT_LEAST_MS);
      const total = rows.reduce((sum, row) => sum + Number(row.n), 0);
      const pending = rows.reduce((sum, row) => sum + (FINISHED[row.state as Status] ? 0 : Number(row.n)), 0);
      return { counts, total, pending, lastDay: Number(lastDay?.n), failedLastHour: Number(failed?.n), oldestApprovedMs: age("approved"), oldestExecutingMs: age("executing") };
    },
    /** What each installation did since `since`: its latest change, the chat runs answered and failed, and whether a step is
     * executing. Counted from indexes alone, never the runs' text. */
    activity(since: number) {
      const counted = db.prepare(`SELECT state,count(*) n FROM runs WHERE installation=? AND updated>=? AND state IN ('completed','failed') AND ${KIND}='message' GROUP BY state`);
      const latest = db.prepare("SELECT max(updated) at FROM runs WHERE installation=?");
      const executing = db.prepare("SELECT 1 FROM runs WHERE installation=? AND state='executing' LIMIT 1");
      return db.prepare("SELECT i.id,i.bot,b.tenant FROM installations i LEFT JOIN bindings b ON b.bot=i.bot").all().map(row => {
        const id = String(row.id), at = latest.get(id)?.at;
        const counts = Object.fromEntries(counted.all(id, since).map(one => [String(one.state), Number(one.n)]));
        return { id, bot: String(row.bot), tenantHash: row.tenant === null ? undefined : String(row.tenant), lastActivityAt: at === null ? undefined : Number(at),
          answers: counts.completed ?? 0, failures: counts.failed ?? 0, executing: !!executing.get(id) };
      });
    },
    lastFailure(installation: string) {
      const row = db.prepare(`SELECT data FROM runs WHERE installation=? AND state='failed' AND ${KIND}='message' ORDER BY updated DESC LIMIT 1`).get(installation);
      return row && decode({ data: row.data }).failure;
    },
    /** The latest verified backup, which covers every installation. */
    backupAt() {
      const at = db.prepare("SELECT max(backupAt) at FROM protection").get()?.at;
      return typeof at === "number" ? at : undefined;
    },
    remove(bot: string) { db.prepare("DELETE FROM installations WHERE bot=?").run(bot); },
    /** The tenant (hashed) of each installation here, null for one without; a binding outlives its installation. */
    tenants() {
      return db.prepare("SELECT DISTINCT b.tenant FROM installations i LEFT JOIN bindings b ON b.bot=i.bot").all()
        .map(row => row.tenant === null ? null : String(row.tenant));
    },
    /** Puts an installation on the same hold a restore leaves: only `recover` reopens it. */
    hold(installation: string) {
      db.prepare("INSERT INTO protection (installation,generation,held) SELECT id,'',1 FROM installations WHERE id=? " +
        "ON CONFLICT(installation) DO UPDATE SET held=1").run(installation);
    },
    installationOf(bot: string) {
      return db.prepare("SELECT id FROM installations WHERE bot=?").get(bot)?.id as string | undefined;
    },
    find(installation: string, id: string, scope?: Scope) {
      const row = db.prepare("SELECT data FROM runs r WHERE installation=? AND id=?" + scopeQuery(scope))
        .get(installation, id, ...args(scope));
      return row && decode({ data: row.data });
    },
    replay(installation: string, scope: Scope, request: string) {
      const row = db.prepare("SELECT digest,data FROM runs WHERE installation=? AND subject=? AND resource=? AND request=?")
        .get(installation, scope.subject, scope.resource, request);
      return row && { digest: row.digest, entry: decode({ data: row.data }) };
    },
    continued: (id: string) => !!db.prepare("SELECT 1 FROM runs WHERE parent=?").get(id),
    recent(installation: string, scope?: Scope) {
      // The plus keeps SQLite from walking the index on `updated`, which holds everyone's runs.
      const updated = scope && hasFewRuns(installation, scope) ? "+updated" : "updated";
      return db.prepare("SELECT data FROM runs r WHERE installation=?" + scopeQuery(scope) + " ORDER BY " + updated + " DESC, rowid DESC LIMIT 25")
        .all(installation, ...args(scope)).map(row => decode({ data: row.data }));
    },
    work(installation: string) {
      const rows = db.prepare("SELECT data FROM runs WHERE installation=? AND state IN ('approved','executing') ORDER BY updated,rowid").all(installation);
      return rows.map(row => decode({ data: row.data }));
    },
    cursor(installation: string) {
      return Number(db.prepare("SELECT max(cursor) AS latest FROM changes WHERE installation=?").get(installation)?.latest ?? 0);
    },
    active(installation: string, scope?: Scope) {
      return db.prepare("SELECT data FROM runs r INDEXED BY active WHERE installation=? AND state IN ('starting','running','operator_required','waiting','review','approved')" + scopeQuery(scope))
        .all(installation, ...args(scope)).map(row => decode({ data: row.data }));
    },
    /** Seconds until one more run finds room; undefined when it does now. */
    secondsToRoom(installation: string, now: number): number | undefined {
      const open = db.prepare("SELECT count(*) n FROM runs INDEXED BY active WHERE installation=? AND state IN " + OPEN).get(installation);
      if (Number(open?.n) >= RUNS_OPEN) return 60;
      if (stored(installation) < RUNS_KEPT) return undefined;
      const oldest = db.prepare("SELECT updated " + CLEARABLE + " ORDER BY updated LIMIT 1").get(installation, installation);
      const early = Number(oldest?.updated ?? now) + KEPT_AT_LEAST_MS - now;
      return early > 0 ? Math.ceil(early / 1000) : undefined;
    },
    /** Stores a new run. Then runs past their time make way for it and, past the number kept, the oldest: not the one it goes on from. */
    create(installation: string, request: string, digest: string, entry: Entry) {
      const { run } = entry;
      commit(() => {
        db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?)").run(run.id, installation, run.subject, run.resource,
          request, digest, run.status, run.updatedAt, run.kind === "message" ? run.parentId ?? null : null, JSON.stringify(entry));
        record(installation, run);
        clear(installation, run.createdAt - KEPT_AT_MOST_MS, CLEARED_AT_ONCE);
        const over = stored(installation) - RUNS_KEPT;
        if (over > 0) clear(installation, run.createdAt - KEPT_AT_LEAST_MS, Math.min(over, CLEARED_AT_ONCE));
      });
      notify(installation, run);
    },
    update(installation: string, entry: Entry, status: Status, at: number) {
      const previous = entry.run.status;
      if (previous === status) return;
      const run = { ...entry.run, status, updatedAt: at };
      commit(() => {
        const result = db.prepare("UPDATE runs SET data=?,state=?,updated=?,parent=? WHERE installation=? AND id=? AND state=?")
          .run(JSON.stringify({ ...entry, run }), status, at, run.kind === "message" && (entry.messageId || !["failed", "cancelled"].includes(status)) ? run.parentId ?? null : null, installation, run.id, previous);
        if (!result.changes) throw new Error("Stale platform transition");
        record(installation, run);
      });
      entry.run = run;
      notify(installation, run);
    },
    events(installation: string, after: number, scope?: Scope): Change[] {
      // SQLite reads the tables of a CROSS JOIN in the order they are written.
      const source = scope && hasFewRuns(installation, scope)
        ? "runs r CROSS JOIN changes c ON c.runId=r.id WHERE r.installation=?"
        : "changes c CROSS JOIN runs r ON r.id=c.runId WHERE c.installation=?";
      return db.prepare("SELECT c.cursor,c.runId,c.status,c.at FROM " + source + " AND c.cursor>?" + scopeQuery(scope) + " ORDER BY c.cursor LIMIT 100")
        .all(installation, after, ...args(scope)) as Change[];
    },
  };
}

export type Journal = ReturnType<typeof openJournal>;
