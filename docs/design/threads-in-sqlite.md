# Threads in SQLite — design

Version 5, 2026-12-06. Stages (a) and (b) are built and shipped (0.1.196 and 0.1.198); the rest is proposed. Each
section says what it decides. Claims about the app were checked against `main` at `6d1db53a` (0.1.195); version 5's
claims about stage (b) were checked against `main` at `5cb1bf1` (0.1.198). Claims about the Cloud Admin come from its
rollback-floor design, which was written against the Admin's `main` at `93748c51`. That design is what this one aligns
with; no Admin code was run.

Version 5 answers the third review, records six decisions the owner made on 2026-12-06 (listed under "Decision"), and
adopts the owner's rules for conversation states. It makes these changes:

- **The reader stage is split.** (c1) is load-compare, the numbers the gates read, the backup fixes and the schema
  additions, at format 2/2. (c2) is the code for flipped folders, at reads 3 (section 4).
- **The release table is corrected.** 0.1.198 is stage (b) at 2/2, not the reader.
- **`user_version` is a ladder:** 1 is stage (b), 2 is the (c1) shape, 3 is a flipped database. A release that does not
  know a number leaves the file alone. This is what keeps 0.1.198 from rebuilding a flipped folder's rows (section 2).
- **Which copy wins is decided per file**, from the records themselves (`threadsIn`) and the database's `layout`. The
  marker only keeps older releases out (4 (c2)).
- **The flip's first commit makes the database say it is flipped.** The marker is written after it. A step that fails
  while the process lives has a rule (4 (d)).
- **A flipped folder is written one way**, by the reader release and by the flip release. The reader no longer writes
  threads inline again after a rollback.
- **No code path may discard rows in a flipped folder.** One check, `mayDiscardRows`, answers for all of them.
- **A folder's state is decided before any switch is read.** No switch applies to a flipped folder.
- **Flips are staged by an allowance in the remote flag**, bundled at 0, and happen only in a process that fetched it.
- **Gate numbers survive restarts.** They live in a small history file beside the database.
- **Backups of a flipped folder hold every thread.** The workspace backup materializes them, and the Cloud stage
  copies a matched set or fails.
- **New sections:** 13, conversation states and lists (nothing deletes a conversation automatically); 14, the release
  plan, gates and stop conditions.

Version 4 answered the review of the stage (a) pull request. It made these changes:

- **Row-only commits leave evidence outside the database.** A small file, `registry.generation`, holds the database's
  id and generation and is rewritten after every commit; a commit that changes a permission field syncs it before the
  save returns. A database older than that file is a stop with the recovery choice, so an older copy, or one that lost
  its WAL, can no longer bring back a revoked permission silently (sections 2, 4 (c2), 8).
- **A save that throws leaves nothing after a restart.** The commit before a JSON rename also writes an undo record:
  the previous text of every row it changed, the tombstones it added or removed, and its pending hash. A failed rename
  applies it; if that compensating commit fails too, the record stays, and the next start applies it whenever the
  file's hash shows the rename did not happen (4 (c2), the crash table in 4 (d)).
- **Unaccepted and damaged copies stay out of workspace backups:** `bots.json.unaccepted-*`, `groups.json.unaccepted-*`
  and `registry.db.damaged-*` are excluded like the before-rows copies, and a restore moves them into its safety copy
  (section 6).
- **A Cloud backup may hold a save whose rename had not finished.** Its restore is the crash state "a record save
  crashed between its commit and its rename", which the undo record now rolls back; the crash table has the row
  (sections 4 (d), 6).
- **Per-task `BotsText` moves back to (b)**, where the rows read it; in (a) it cost CPU with nothing reading its output
  (section 3, the release table, section 12).
- **(a) gained** a test-mode naming check (a change that edits a thread its save does not name fails a test) and a
  fault matrix over every narrowed rollback (section 3).
- **The sentinel's source fingerprint** is listed as a reader that needs `registry.db` before the reader stage.

Version 3 answered the second review. It made these changes:

- **A folder counts as flipped on any of three pieces of evidence**, not on the marker alone. A marker that went back
  to 2 can never wipe threads.
- **When a save changes a bot or room record, a failed write of the JSON throws**, after a commit that puts the rows
  back. Bot and room deletions leave tombstones.
- **Accepted file hashes are kept as a short history.** A file with an unknown hash no longer stops the server: the
  rows win and the file is kept as a copy. The server stops only on evidence that the rows are older, and a desktop
  gets two buttons to go on from there.
- **Rows of an owner missing from `bots.json` are never deleted.**
- **The flip is one synchronous block**, and a folder already at marker 3 carries on from step 4. The crash table
  covers every state the review found.
- **Once flipped, a whole compare runs every 60 s**, and permission fields change only through saves that name the
  thread.
- **The file identity is a hash folded from the per-bot hashes.** Automatic WAL checkpoints are off, and checkpoints
  are counted in the gate. Naming check 2 can point at the line that made a change.
- **Backups:** the Cloud stage copies the JSON pair consistently with the database, and a restore moves the old
  database copies aside.
- **New section: notes for the owners of the Admin design.**

Version 2 answered the first independent review. It made these changes:

- **Rows in a format-2 folder are compared, never loaded.** Only a folder that has been flipped loads its threads from
  rows.
- **A failed row write in a format-2 folder never throws.**
- **The file identity is a content hash.**
- **A format-3 folder never creates or deletes its database.** It stops plainly when the database is missing or
  damaged.
- **The flip is made safe.** The dirty rows commit first, the directory is synced after the rename, and the format
  marker is stamped at the flip, folder by folder.
- **Backups are fixed in every path.** That covers the workspace backup, the Cloud backup stage and the Admin's lists.
- **The verifier is fully defined.** So is a remote flag that desktops can reach.
- **Performance claims are corrected.** Active-thread fields stop being copied into the bot record, the whole-pass
  policy is defined, the gate measures bytes, fsyncs and CPU, and a new section lists what still grows with thread
  count.
- **Names and order follow the Admin design.**

## Decision

Move every bot thread and room thread (the `tasks` lists in `bots.json` and `groups.json`) into a `threads` table in a
new database, `<data>/registry.db`. One row per thread, holding the record as JSON. Bot and room records stay in
`bots.json` and `groups.json`. The in-memory registry (`store.bots[].tasks`, `store.groups[].tasks`) stays as it is, so
the 85 server files that read `.tasks` don't change. Only the write path and the load path move.

Until a folder is **flipped**, its JSON stays the only truth and its rows are a checked copy. The flip happens once
per folder, in (d), and only after that folder has proved its rows. From then on the rows are the truth for threads,
and the folder is format 3.

| Stage | Release | What | Format |
|---|---|---|---|
| (a) seam | 0.1.196, shipped | the seam, with no change in behaviour | 2/2 |
| (b) dual-write | 0.1.198, shipped | rows written beside the JSON, with a verifier and a switch | 2/2 |
| (c1) compare | next | load-compare, the history file, health fields, backup fixes, schema version 2 | 2/2 |
| (c2) reader | after gate 1 | reads and writes flipped folders; flips none | writes 2, reads 3 |
| soak | after (c2) | fixes only | 2/3 |
| (d) the flip | after gates 2 and 3 | may flip a folder, by allowance | 3/3 |

App items A1 and A2 from the Admin design shipped in 0.1.196. A3 (the step rule checked against the last published
release) and A4 (the contributing text) are not built; both ship in (c1), before the reads-3 release is prepared.

### Decided on 2026-12-06

The owner decided these six points. The rest of the document follows them.

1. **Stage (c) is split.** (c1) is built now at 2/2. (c2) is built after this revision.
2. **The reader release never writes threads inline again after a rollback.** On a flipped folder it writes exactly
   as (d) does. Only (d) may flip a folder.
3. **Flips are staged by a remote allowance, bundled at 0:** named installs first, then a percentage. A folder flips
   only in a process that fetched the flag within the last hour.
4. **Settling by time is derived.** Only an explicit close is stored.
5. **Desktops flip last, per folder,** and never on a network or synced folder.
6. **Paged lists are built alongside the flip,** not after it. They shorten the list walks that froze servers; the
   flip does not.

## 1. Goals, non-goals, numbers

### Goals

1. The cost of a thread change does not grow with the number of threads a bot has.
2. No crash, power loss, rollback, restore or backup loses more than it loses today.
3. Each stage can be rolled back to the release before it without losing data. This is the two-release rule in
   CONTRIBUTING.md ("Changing how data is stored").
4. The switch that turns this off is server-side, never a person's setting.
5. No conversation is deleted unless a person asked for that conversation to be deleted (section 13).

### Non-goals for stages (a) to (d)

These are follow-ups (section 9):

- the paged list endpoint and the client changes for it. They do not depend on the flip, and are planned in
  section 13 and built alongside it (`GET /api/bots` still sends every thread, through `wireBot` in `server/index.ts`);
- loading threads lazily, or dropping `bot.tasks` from memory;
- `routines.json` and `webhooks.json`;
- moving bot or room records out of the JSON.

### Numbers to beat

From the storage audit: the real `Store`, one bot, synthetic threads of 1,008 bytes, on the audit's laptop
(`omb-audit-bench/results.ndjson`). The 11k cells had 20 samples, so their p95 is their maximum, and their p50 swings
between 24 and 40 ms across near-identical operations. Read the wall times as rough. The bytes and write counts are
exact.

| Cell | 100 threads (fsync floor) | 11,168 threads today |
|---|---|---|
| `bots.json` size | 96 KB | 10,689 KB |
| load / parse / heap | 5.8 ms / 0.2 ms / 0.5 MB | 152 ms / 20 ms / 14.5 MB |
| rename (`now`), p50 / p95 | 4.1 / 5.1 ms | 28.5 / 55.7 ms |
| engine session (`pass`), p50 / p95 | 4.0 / 16.7 ms | 39.8 / 65.7 ms |
| turn bookkeeping, batched, p50 / p95 | 4.0 / 4.9 ms | 23.8 / 39.1 ms |
| turn bookkeeping, unbatched (4 saves) | 16 ms, 322 KB | 93 ms, 42.7 MB |
| usage (`later`, flushed), p50 / p95 | 4.0 / 4.1 ms | 23.4 / 59.3 ms |
| create, p50 / max | 4.0 / 6.1 ms | 72.7 / 294 ms |
| delete, p50 / max | 4.1 / 6.8 ms | 72.0 / 146 ms |
| serializing the bot | 0.08 ms | 23.8 ms |
| bytes written per thread change | 96 KB | 10.7 MB |

Kept for section 9, not targets here:

- `GET /api/bots` sends 5.8 MB for that bot.
- `routines.json` is 8.4 MB at its 2,000-run cap; a save is 19 ms p50, every 5 s while a run is active.
- `webhooks.json` is 2.4 MB; a save is 6 ms p50 on every delivery.

### Targets for a flipped folder at 11,168 threads

None of these is measured yet. Time targets are stated against the host's own fsync floor (the 100-thread cell), so
they hold on any machine. The gate itself measures bytes, syncs and CPU (section 11).

| Operation | Syncs | Bytes | Time |
|---|---|---|---|
| A change to any thread's fields: title, read mark, engine session, what was handed, usage. Includes the active thread, since its fields are no longer copied into the bot record (section 3). | 1 (WAL) | ≤ 64 KB | p50 ≤ 1.25 × floor |
| Turn bookkeeping, batched | 1 | ≤ 64 KB | p50 ≤ 1.25 × floor |
| A create that does not make the thread active (routine and webhook runs, work threads: `createTask(…, false, …)`, `server/index.ts:8665`, `:13521`) | 1 | ≤ 64 KB | p50 ≤ 1.25 × floor |
| A change to a thread's permission fields | 2 (WAL, `registry.generation`) | ≤ 64 KB | p50 ≤ 2 × floor |
| A change to a bot or room record: settings, permissions, a section, the active-thread pointer (a create that activates, a switch, deleting the active thread), an owner created or deleted | 3 (WAL, `bots.json`, its folder); 4 with a bot-level permission | ≤ 64 KB plus the bot records | p50 ≤ 3 × floor; max ≤ 40 ms |
| CPU per thread change | — | — | independent of thread count (≤ 1.2 × the 100-thread cell) |
| Load | — | — | ≤ 152 ms; heap no worse |
| Backfill of 11,168 rows | — | — | ≤ 300 ms once, in one transaction |

Before the flip (stages b and c), a thread change costs more than today, because the JSON is still written whole. The
gate for those stages:

- **Commits:** at most one extra commit per save, with no fsync inside it.
- **Checkpoints:** `registry.db` runs with automatic checkpoints off and checkpoints on an idle timer (section 2), so
  no save pays for one. The gate counts checkpoint syncs separately and caps them at one per 30 s of activity.
- **CPU:** at most 10 % more per save, including the identity hash.
- **Bytes:** on top of today's, only the changed rows.

## 2. Schema

### Which file: a new `registry.db`

| Candidate | For | Against |
|---|---|---|
| `messages.db` | A thread deletion would be one transaction with its transcript (`mdb.deleteThreads`, `server/message-db.ts:651`). | It runs `synchronous = NORMAL` on a connection shared with every message write. `db()` closes and reopens the handle when the file is gone (`FILE_RECHECK_MS`). It is large, with full-text search triggers and a search worker. Rows that are not yet trusted could not be thrown away as a file. |
| `runtime.db` | Already a store of JSON records. | Holds assignments, with their own lifecycle and validation. Brings nothing else. |
| **`registry.db` (new)** | Its own pragmas (`FULL` once flipped) and its own `user_version` from day one. Small (about 12–20 MB at 11k threads), so a check and a daily copy are cheap. Disposable while unflipped. | A deletion is two commits, as today. A new file must be added to every list in section 6. |

**Decision: `registry.db`.** A deletion keeps today's order: `mdb.deleteThreads(ids, beforeCommit)`, where
`beforeCommit` is now a registry commit instead of the `bots.json` rename. A crash between the two commits leaves
transcript rows that no thread names, exactly as today. Nothing removes those rows: the orphan sweep is off by
default and never removes transcripts (`server/host/orphan-sweep.ts:1-14`). They stay inert and are dropped by a later
delete of the same thread id, which never comes. This is today's behaviour, unchanged. Owner question 1.

### Tables

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;          -- unflipped: rows are a checked copy. FULL once the folder is flipped.
PRAGMA fullfsync = ON;                -- the same full-flush fsync atomic.ts gets, where the OS has one; ignored elsewhere
PRAGMA checkpoint_fullfsync = ON;
PRAGMA busy_timeout = 100;            -- unflipped (b): a commit never waits long on a disposable copy; a timeout marks
                                      -- the rows stale and the next flush catches up. At most 250 once the folder is
                                      -- flipped (250 in the reader): the connection is synchronous, so a wait blocks
                                      -- the whole server. Only a start waits longer: it tries a locked open 12 times.
                                      -- The close's checkpoint is PASSIVE, so a reader (the Cloud stage's snapshot)
                                      -- never holds up the maintenance flush or shutdown.
PRAGMA journal_size_limit = 16777216;
PRAGMA wal_autocheckpoint = 0;        -- no checkpoint inside a save: an idle timer runs PASSIVE checkpoints (every
                                      -- 30 s when the WAL is over 1 MB), forced at 16 MB, and at close

-- user_version 2 (stage c1). Version 1, as 0.1.198 made it, is the same table without the columns from order_at down
-- and without the last three indexes. A version-1 database is disposable: (c1) drops the table and backfills.
CREATE TABLE IF NOT EXISTS threads (
  thread_id   TEXT PRIMARY KEY,
  owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('bot', 'group')),
  owner_id    TEXT NOT NULL,
  seq         INTEGER NOT NULL,                         -- list order within the owner, ascending = tasks[] order
  record      TEXT NOT NULL CHECK (json_valid(record)), -- the thread exactly as the JSON stores it
  routine_run_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.routineRunId')) VIRTUAL,
  order_at     GENERATED ALWAYS AS (coalesce(json_extract(record, '$.lastThreadOrderAt'), json_extract(record, '$.createdAt'), 0)) VIRTUAL,
  archived_at  GENERATED ALWAYS AS (json_extract(record, '$.archivedAt')) VIRTUAL,
  closed_at    GENERATED ALWAYS AS (coalesce(json_extract(record, '$.closedAt'), json_extract(record, '$.closedBy.at'))) VIRTUAL,
  deleted_at   GENERATED ALWAYS AS (json_extract(record, '$.deletedAt')) VIRTUAL,
  pinned       GENERATED ALWAYS AS (json_extract(record, '$.pinned') IS 1) VIRTUAL,
  opened_by    GENERATED ALWAYS AS (json_extract(record, '$.openedBy.threadId')) VIRTUAL,
  creation_key GENERATED ALWAYS AS (json_extract(record, '$.creationKey')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS threads_owner ON threads(owner_kind, owner_id, seq);
CREATE INDEX IF NOT EXISTS threads_routine_run ON threads(routine_run_id) WHERE routine_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS threads_list ON threads(owner_kind, owner_id, order_at DESC, seq)
  WHERE deleted_at IS NULL AND archived_at IS NULL AND routine_run_id IS NULL;
CREATE INDEX IF NOT EXISTS threads_opened_by ON threads(opened_by) WHERE opened_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS threads_creation_key ON threads(owner_kind, owner_id, creation_key) WHERE creation_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Owners that a committed save deleted, and (at the flip) the transcript-only thread ids already on disk. The 'thread'
-- kind is in the table as shipped and is not used: a deleted thread keeps its own row (section 13).
CREATE TABLE IF NOT EXISTS tombstones (
  kind TEXT NOT NULL CHECK (kind IN ('bot', 'group', 'thread', 'orphan')),
  id   TEXT NOT NULL,
  at   INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
PRAGMA user_version = 2;              -- 3 once flipped (below)
```

**Columns or JSON.** `record` is the truth. It is the text `BotsText` builds for that thread, the same string that goes
into the JSON file (section 3), so the verifier compares strings and a new optional field needs no schema change.
Every other column is structural (owner, order) or a `VIRTUAL` generated column read from `record`. A generated column
can never disagree with the record, and adding one later (`ADD COLUMN … VIRTUAL` plus an index) is additive and needs
no format change. Measured on 20,000 rows of about 1 KB: adding the columns takes under a millisecond, building the
three new indexes takes 36 ms, and no row is rewritten. So a later state needs a field in `record` and, at most, one
more virtual column and index, whether the folder is flipped or not.

**The table is not `STRICT`, and the virtual columns carry no type.** Measured: in a `STRICT` table a typed virtual
column refuses the whole row when the record holds an odd value in that field (a date stored as text, a fraction).
That would fail a row commit over a value the JSON accepts. An untyped column takes whatever the record holds.

**What must not change after the flip** is the table's shape (the primary key, the meaning of `seq`), the names of
the fields inside `record`, and where a deleted thread lives (its own row). Those are settled here.

**Indexes asked for, and the answer:**

- `thread_id` is the primary key. `taskByThread` keeps using memory (`server/thread-lookup.ts`) until section 9.
- Bot and room lookups share one index, `threads_owner (owner_kind, owner_id, seq)`. It also serves loading in list
  order and deleting an owner.
- The routine run id has a partial index.
- **`threads_list` is the list index.** It follows the order the app sorts by today (`orderedThreadList` in
  `packages/phone-protocol/src/thread-list.ts`: pinned first, then `lastThreadOrderAt ?? createdAt`, then list order), and it
  leaves out deleted, archived and routine-run threads. Pinned threads are few and are read by a second small query.
  Snoozed and settled are decided in code, because they depend on the clock.
  - The page query runs down on `order_at` and up on `seq`, so a row-value comparison does not fit:
    `… AND (order_at < ?1 OR (order_at = ?1 AND seq > ?2)) ORDER BY order_at DESC, seq LIMIT 25`. Measured: it uses the
    index with no sort step.
  - **The paged list breaks a tie by thread id, not by `seq`** (section 13, "The cursor"). `seq` is a position: it is
    rewritten when a list is reordered, and memory has none to offer while a folder is unflipped. When rows become the
    source, the page query becomes `… AND (order_at < ?1 OR (order_at = ?1 AND id > ?2)) ORDER BY order_at DESC, id`.
    The index still serves it: rows that share an `order_at` are few (the same millisecond, or no time at all), and
    only those are sorted. That query has not been measured yet.
  - It is added in (c1), before anything reads it, so that the load-compare can check it: the list query's answer must
    equal the list memory gives (section 13).
  - Measured cost: the three new indexes together add about 2 microseconds to a row write, beside a sync of about
    4 ms.
- `threads_opened_by` finds the conversations a thread opened, for the delete cascade (section 13).
- `threads_creation_key` is **not unique**. While the JSON is the truth, a duplicate key in the file must not fail a
  commit. The route enforces the rule; the index makes the look-up cheap.
- **Busy has no column and no index.** `busy`, `activity` and `turnStartedAt` are never saved: `persistedBot` strips
  them (`server/registry-store.ts:74`) and the load resets them (`server/store.ts:518-521`). The busy count stays in
  memory (`busyThreads` in `server/thread-lookup.ts`).

**Order and duplicates.** `seq` keeps the order of `tasks[]`:

- A prepend takes `min(seq) - 1`, an append takes `max(seq) + 1`, and a deletion leaves a gap.
- Any other change of order renumbers that owner's rows in one transaction. Only whole-list replacements do that
  (`patchBot({ tasks })` from `server/cloud-chat-merge.ts:240` and `server/team-backup.ts:220`).

Thread ids come from `newId()` (`server/task-record.ts:18`). For a repeated id:

- the first occurrence is the row, as `taskIn` answers;
- each later copy counts in `duplicates`;
- a folder with duplicates is never flipped, and the doctor reports it.

**Rooms.** Room threads go in the same table with `owner_kind = 'group'`.

- Direct-message rooms have no `tasks` (`server/store.ts:437-442`), so they have no rows.
- Rooms never take `later`, so their rows are always written at once.
- The flip takes `tasks` out of `groups.json` too, under the same format number, so this is one two-release step,
  not two. Owner question 2.

**`registry_meta` keys:**

| Key | Holds |
|---|---|
| `identity.bots`, `identity.groups` | Unflipped: the folded hash (section 4 (b)) of the file the rows were last committed against |
| `history.bots`, `history.groups` | Flipped: the last 8 hashes a row-aware version committed for that file, each `pending` (committed before its rename) or `accepted` (renamed successfully) |
| `flip` | `{ at, by, hashes: { bots, groups }, threads }`: written by the flip's first commit: the folded hash of each file as it was, and the thread count |
| `generation` | a counter raised by every commit; flipped records carry the generation they were written after (section 4 (c2)) |
| `database_id` | a random id set when the database is created; `registry.generation` names it |
| `undo` | Flipped: present only between a record save's commit and the commit that accepts its rename: one pending hash **per file** the save writes, the previous text of every row and every record the save changed (or "absent"), and the tombstones it added or removed (section 4 (c2)) |
| `backfill` | `{state, rows, at, by}` |
| `verify` | `{passes, rowsCompared, mismatches, repaired, permissionRepairs, lastCleanAt, cleanStreak}`: a copy for the doctor. Stage (b) writes it and never reads it back, so the numbers a gate reads live in `registry-history.json` (below) |
| `layout` | `"json"`; `"flipping"` during the flip; `"rows"` once flipped |
| `health` | `{jsonWriteFailures, unacceptedFiles, orphanOwners}` |
| `written_by` | the version that wrote it |

**`registry-history.json`** (0600, beside the database, written atomically; from (c1)). The numbers that decide a
flip must not live in a file that stages (b) and (c1) may delete and rebuild, and must not start at zero in every
process: Clouds restart nightly. It holds:

- the last 30 starts: the version, whether the stop before it was clean, and the load-compare result with its counts;
- verifier passes per day, for 14 days;
- the last "wrong" result, with its counts and time;
- `flip_blocked`, with its reason and time;
- the flip's own record: time, duration, and the thread counts before and after.

It is read at start. The health report sends it as `threadRows.history`. It is excluded from workspace backups and
moved aside on a restore, like `registry.generation`.

**`registry.generation`** (flipped folders only, 0600). A file of one fixed-width line (192 bytes, padded with
spaces), `{"database":"<database_id>","generation":N,"sum":"<checksum>"}`, rewritten in place (no temp file, no
rename) after every commit. `server/cloud-backup-stage.ts` reads the same `database` and `generation` fields. A recovery
choice adds `"accepted":N`: a person chose to go on with this database at generation N, so the start that follows does
not stop on files that are newer than it (4 (c2)); the field goes at the first commit after the files are written
again. It is
the evidence outside the database that row-only commits happened: a thread change in a flipped folder does not touch
`bots.json`, so without it a database put back from an older copy, or one whose WAL was lost, would look current
(section 4 (c2), evidence 3). A torn or unreadable file counts as missing, which is never evidence on its own.

**`user_version` says which code may touch the file.**

| Value | Written by | Meaning |
|---|---|---|
| 1 | 0.1.198 | stage (b) rows, disposable |
| 2 | (c1) and later, on an unflipped folder | the schema above, disposable |
| 3 | the flip's first commit | the rows are the truth |

A server that meets a number above what it knows does this:

- If it has no flipped-folder code, or the folder is unflipped: it runs with rows off and leaves the file alone. The
  JSON is complete in every such case but one (next paragraph). 0.1.198 already behaves this way
  (`server/registry-db.ts`, `RegistryDbVersionError`).
- If it knows the flipped layout and the folder is flipped: it stops with one plain line, as `DataFormatError` does.

**Why the flip must raise the number.** Releases up to 0.1.198 read format 2, and only the marker file keeps them off
a flipped folder. A missing marker counts as format 1, so they start. Without the fence, 0.1.198 then does this: the
store finds no `tasks` and gives every bot one thread; five seconds later its row code sees an identity that does not
match and rebuilds, which deletes every row that is not in the file. Every thread but each bot's active one is gone.
With `user_version` 3 that rebuild never runs: 0.1.198 leaves the database alone. What is left is a rewritten
`bots.json`, which 4 (c2) handles on return.

One case is not covered, and cannot be in a release already shipped: 0.1.198 deletes a database it judges damaged.
That needs a lost marker and a damaged file together. The daily copy is the way back.

This closes gap 3 of CONTRIBUTING.md for this database.

## 3. The storage seam

### `RegistryStore` (`server/registry-store.ts`) after stage (a)

| Call | Change |
|---|---|
| `loadBots()`, `loadGroups()` | Signature unchanged. |
| `writeBots(bots, current)`, `writeGroups(groups)` | Unchanged. In the row layout these are whole passes. The lists that save before memory changes (`current = false`: `switchTaskModel` 2054, `followBotModel` 2074, `setAllThreadApprovalMode` 2088, `applyTeamSetup` 1365, `retireInstances` 1761, `renameSection`, `deleteSection`, `patchBot`) are written in one transaction, and a failure rolls it back with memory untouched. |
| `upsertThread(owner, threadId, durability, write)` | Unchanged, plus `upsertThreads(owner, threadIds[], …)`. |
| `changedInPlace(owner, threadId?)` | Gains the thread. |
| **new** `deleteThreads(owner, threadIds, write)` | Goes through the same narrowed path as `upsertThread` (in the JSON layout: the bot is named and the save narrowed, as a delete is today, not a whole serialization). The row layout deletes the rows. Runs inside `mdb.deleteThreads`' `beforeCommit`. |
| `deleteOwner(owner, write)` | The row layout deletes the owner's rows in the same commit. |
| `batch(run)` | Unchanged. The row layout queues `pass` rows under one `saveSoon` key, so the end of `batchSaves` writes one transaction. |
| **new** `close()` | Called by the maintenance flush (`server/index.ts:11875`) and at shutdown (`:15134`), beside `closeMessageDb()`. |

### `BotsText` keeps a text per thread (in stage b)

Today `BotsText` (`server/bots-text.ts`) keeps one text per bot. In (b) it keeps one string per task as well, and a
bot's text is built from them, byte for byte the same, which the byte-identity test proves. The rows are then written
from exactly the strings the JSON was built from. A change made in place that rides along in the bot's text
(`bots-text.ts:2-5`) rides along in its rows too.

It was built for (a) and held back by the review of that stage: it costs 10–15 % more CPU per save of a bot with
thousands of threads, and in (a) nothing reads the per-task strings. In (b) it should serialize only the threads a
save names (once the naming check proves every in-place change is named), which is where it pays for itself. An array
hole, or a task that serializes to nothing, must become `null`, as `JSON.stringify` of the whole array does.

### `Store` (`server/store.ts`) changes in (a), behaviour kept

- `commitBotChange` and `commitGroupChange` gain `threads: { ids: string[]; touched?: object }`. The ids name rows,
  and the snapshot is narrowed to the touched task. The delete paths were checked:
  - `deleteTasks` changes only the bot's fields (`mirrorActiveTask`, `refreshBotActivity`, `bot.unread`). It assigns
    a new list. The thread it builds when nothing is left (`nextOpenThread(kept) ?? buildTask(bot)`, 2227-2229) is
    named too.
  - `deleteGroupTasks` changes only the room's fields (`mirrorActiveGroupTask`, `refreshGroupUnread`,
    `server/group-task-state.ts:17-20`, `54-56`).
- `createTask` and `forkTask` name the new thread. Room calls name their thread.
- `noteThreadActivity` (549) passes the thread to `changedInPlace`.
- `setTaskActivity` (1606-1608) keeps its whole `saveBots()`. It only adds `changedInPlace(owner, threadId)` first.
  Making it narrowed would schedule a whole pass and could make `assertNarrowed` throw.
- `deleteTasks` and `deleteGroupTasks` call `registry.deleteThreads`.
- Known unnamed in-place changes get named. The first one is `server/cloud-chat-merge.ts:250`, which sets
  `task.outside = true` with no save. The test-mode thread check in (b) finds the rest.
- **Failure-injection tests:** each changed call site runs with an injected save failure. Memory after the failure
  must equal memory before the call, as today. The byte-identity test fails a save at five points (`OwnedFile.write`,
  the temp file's open, its fsync, the rename, just after the rename) and compares memory after every step; a fault
  matrix runs every narrowed call site at each of them.
- **Test-mode naming check:** under `VITEST` or `OMB_BOTS_SAVE_CHECK=1`, `commitRegistryChange` also copies every task
  the change does not name, and throws (putting them back) when the change edited one of them or the list in place.
  Production takes no extra copy.

### Unchanged

Every reader is unchanged:

- `tasks()`, `taskByThread()`, `activeTask()`, `projectBotForTask()`, `groupTaskByThread()`;
- the 85 files that read `.tasks`;
- `thread-lookup.ts`, `thread-bot-index.ts`;
- `wireBot` and `wireTask`;
- every route.

Memory stays the source every request reads, through (d).

### Active-thread fields are not copied into the bot record once flipped

Today a change to the active thread is copied into the bot's own record, so `bots.json` changes with it:

- `setResumeCursor` copies the engine cursor (1773-1776);
- `mirrorActiveTask` copies `threadId`, `resumeCursors`, `rewound` and `pinnedMessageId` (2117-2122);
- `bot.unread` is derived from the threads.

The load already recomputes all of them from the active thread (`mirrorActiveTask(b, active)` and
`b.unread = …`, `server/store.ts:523-524`). Format-3 bot records therefore leave out `resumeCursors`, `rewound`,
`pinnedMessageId` and `unread`. Memory keeps them as today. Only `threadId`, the pointer to the active thread, stays
in the record. So `bots.json` is written only when the active thread changes or the bot itself changes.

Room records keep every field except `tasks`. Two reasons:

- A direct-message room has no threads, and its `unread` and `lastReadMessageId` live on the record itself
  (`server/store.ts:938`).
- The load recomputes only `pinnedCwd` and `pinnedMessageId` from a room's active thread (`server/store.ts:462-463`).

Room changes are all saved at once in any case.

### What a narrowed save names once flipped (the whole-pass policy)

Today each narrowed save of `bots.json` schedules a whole serialization within 1 s
(`server/registry-store.ts:161-170`). That is about 24 ms per busy second at 11k threads. Once flipped:

- A thread named by a save is re-serialized and diffed. A bot named without a thread re-serializes only its own
  record, not its tasks.
- In the reader release the whole pass is simple: 60 s after a narrowed save, one whole serialization of the live
  list writes whatever no save named and counts it as `repaired` (unsliced, about 24 ms at 11k threads, at most once a
  minute). In tests and fixture servers a narrowed save that leaves a change out fails at once. The sliced compare
  below comes with the flip.
- A change made in place on a thread no save names is written by the whole compare. Once a folder is flipped, the
  compare starts a pass every 60 s (section 4 (b)), so such a change waits about a minute instead of about a second.
  The pass costs about 150 ms of CPU a minute (0.25 %) in 5 ms slices; today's whole serialization would cost about
  24 ms every busy second. Each such change is a bug: the naming check in (b) makes it a failing test wherever tests
  reach, and in production the compare counts it as `repaired`. Owner question 5.
- **Permission fields change only through saves that name the thread.** These are `approvalMode`, `autoApprove` and
  `alwaysAllow` on a thread. Two checks hold that:
  - **A source-scan test** fails on any assignment to those fields on a task outside the setters that name it:
    `patchTask`, `switchTaskModel`, `followBotModel`, `setAllThreadApprovalMode`, `rewriteGrants` and
    `rewriteGrantLists` (`server/always-allow.ts`), `refreshTaskPermissions`, and the start-up recovery that runs
    before the first whole save (`server/store.ts:349-366`, `recoverThreadGrantsOnce`).
  - **In production**, a permission difference that the compare finds on a row no save named is repaired at once,
    counted as `permissionRepairs`, and raised as an alert in the log and the health report.

  A wider permission can therefore not come back after a crash through an unnamed change, except inside one compare
  window on a path both checks missed.

### Readers outside the `Store`

Stage (a) moves them behind `readRegistryFolder(dataDir)` (new, `server/registry-folder.ts`). It returns bots and rooms
with their threads inline, from the JSON in (a) and also from rows (read-only, no create) from (c1).

| Reader | Needs | Fixed by |
|---|---|---|
| `server/cloud-chat-merge.ts:174` (another folder's roster) | threads | (a) move; (c1) row-aware |
| `server/sentinel/sources.ts:34` | thread ids | (a), (c1) |
| `server/sentinel/scan.ts:95` (the scan's source fingerprint, which includes the stat of `bots.json`) | to see that threads changed | before (c2): once a thread change writes only rows (always from (d), and in a flipped folder), `bots.json` no longer changes with it, so the fingerprint must add `registry.db` and its WAL, or the scan can miss a change that touched only threads |
| `server/workspace-backup-team-private.ts` (`teamPrivateThreads`, `withoutTeamPrivate`, `routinesWithoutTeamPrivate`) | threads and titles | (a), (c1) |
| `teamPrivateAttachments` (`:152`, raw text of both files) | attachment names in thread records | (a), on the materialized text |
| `server/workspace-backup.ts` (privacy 415-419, summary 447 and 608, restore 744) | bots and threads | (a), (c1); section 6 |
| `server/testing/registry.ts` and the 59 test files that read `bots.json` directly | threads | (c2): tests move behind `server/testing/registry.ts` |
| `server/doctor/checks/registry.ts`, `server/headless/main.ts` | readability | (b) adds `registry.db` |
| `scripts/smoke-approval-modes.cjs:167`, `scripts/verify-workspace-backup.ts` | `bots.json` bytes | (c2) |
| `server/team-backup.ts` | the in-memory `Store`, `patchBot({ tasks })` | nothing: a whole pass |
| `server/moved-paths-repair.ts` | rewrites the JSON before the `Store` opens | nothing (below) |
| `legacy-work-threads.ts`, `startup-model-catalog.ts:25` (counts bots), `electron/together-background.mjs:30` (bot fields) | — | nothing |

`moved-paths-repair.ts` runs once, on the first start after an old move, before the `Store` loads. In an unflipped
folder its rewrite changes the content hash, so the JSON wins. A folder flips only on a release that has already run
it.

## 4. The staged rollout

### (a) Seam only — 0.1.196, `DATA_FORMAT` 2/2

Section 3, plus the backup validator fix of section 6, plus A1 and A2 (section 7). `JsonRegistry` maps the new calls
onto what it does today. Nothing new on disk. Proof that nothing changed:

- the byte-identity test (the same bytes as `main` for a scripted sequence);
- the failure-injection tests;
- `assertNarrowed` in the whole test suite.

### (b) Dual-write and verifier — 0.1.198, 2/2

New: `server/registry-db.ts` (open, pragmas, schema, `user_version`, `close`), `server/registry-rows.ts`
(`RowRegistry`: diff, flush, backfill, identity, verifier) and `DualRegistry` in `registry-store.ts`.

**Order.** `bots.json` first (fsync, rename), exactly as today. Then one `NORMAL` transaction holding the changed
rows (from the same per-task strings) and the new `identity`. As built, that transaction is coalesced: every JSON write
in one turn of the event loop (a turn's unbatched bookkeeping is four saves) is followed by one row transaction in the
next turn, holding the rows and identities of every file written. Rows are never written before the JSON they come
from; a crash between the renames and that commit is the same crash state as before (the stored identity does not
match the file, and the next start rebuilds). The shutdown and maintenance close commit what is owed first.

**The identity hash.**
- **During saves:** the identity is a hash folded from the per-record hashes that `BotsText` keeps, one per bot
  record, recomputed only for the records a save re-serialized, in file order. Rooms work the same way from
  `writeGroups`' per-room texts. A save therefore hashes only the bytes it re-serialized. A sha256 of the whole
  10.7 MB text would cost about 5 ms on hardware with SHA instructions and about 25 ms without, which alone could
  break the CPU gate.
- **At load:** the same fold is computed once from the file. Each parsed record is re-serialized, and
  `JSON.stringify` of a record parsed from `JSON.stringify` output gives the same bytes. A hand-edited file does not
  reproduce, so it gets a hash nobody committed and is treated as written by someone else, which it was.

**A failed row write never throws.** The JSON is already on disk, and a throw would make `commitRegistryChange`
restore memory under it. So the failure:

- logs one line;
- keeps the dirty set;
- marks the rows stale, so the verifier skips them and the next flush retries.

The identity is committed with the rows, so after a failed commit the stored identity no longer matches the file. If
the process stops, the next start rebuilds from the JSON. ENOSPC on the JSON throws before any row is written, as
today.

**Dirty rows.** `upsertThread`, `deleteThreads` and `changedInPlace` add rows (thread named) or owners (bot named) to a
dirty set. Every flush writes all dirty rows of every owner, from the per-task strings `BotsText` has just built. Row
writes wait until the backfill is done: the `Store` constructor saves (`server/store.ts:526`) before the backfill
runs, and the backfill takes everything from memory anyway.

**Test checks** (`OMB_THREAD_ROWS_CHECK=1`, on in the test suite, `control:omb` and fixture servers):

1. After each flush, the rows equal the whole serialization.
2. The thread naming check: a task whose string changed while no save named its thread throws.

Check 2 is how every unnamed in-place change is found before the flip.

- **What check 2 can name.** By itself, only the save that exposed the change, not the line that made it.
- **Trace mode** (`OMB_THREAD_ROWS_CHECK=trace`, on in CI): every task object the `Store` loads or creates is wrapped in
  a recording `Proxy`. Each `set` or `delete` on it records the property and a short stack, kept until the next save
  that names the thread. When check 2 fires, it prints the recorded stack of the property that differs, which is the
  line that made the change.
- **Why trace mode is safe:** it is test-only. The wrapped object is the one every caller holds, so the `WeakMap`
  keys (`taskTitleChanges`, the `thread-lookup.ts` positions keyed by the list) stay consistent.

**Rows can be ahead of the JSON.** An unflipped verifier repair writes rows from memory, so for a moment they can hold
a change the JSON doesn't, while the identity still matches. That is harmless while unflipped (the JSON wins at a
restart). It does mean "the rows equal the JSON" is not an invariant, so each unflipped repair also schedules a whole
JSON pass (`saveLater` of a whole `writeBots`). A clean load-compare then depends on that pass having landed. If the
process stops first, the next load-compare sees the difference, rebuilds those rows and blocks the flip, as it should.

**Verifier** (in `RowRegistry`):

- **When.** After the backfill, then every 30 minutes while unflipped. Once flipped, a pass starts every 60 s, with
  one slice per event-loop turn. It calls `flushLaterSaves()` first, so a waiting `later` write cannot starve it. It runs from a timer, so never inside a synchronous batch. When
  a stretch opened by `beginSaves` is still open (`server/routines.ts:1033`), the slice waits one tick and the skip is
  counted.
- **Slices by rows.** 2,000 rows per slice, keyset-paged on `(owner_kind, owner_id, seq)`, at most 5 ms each. Each
  slice is read and compared in one synchronous step. Dirty or stale rows are skipped: they are expected to differ
  until the next flush. A row that changes between slices is simply dirty in the later one.
- **Reports.** `passes` and `rowsCompared`, as well as `mismatches`, `missing`, `extra`, `order` and `duplicates`.
  These go into the log, the doctor, and the health report's `threadRows` counts on servers that send one. Desktops
  send no telemetry (`server/daily-checkin.ts:1-3`), so their counts stay local.
- **Unflipped mismatch.** The owner's rows are rebuilt from memory. `flip_blocked = "mismatch"` is set and
  `cleanStreak` goes to 0.
- **Clearing `flip_blocked`.** From (c1) it lives in `registry-history.json`, not in the database. It is cleared only
  by three clean load-compare starts in a row and seven days without a "wrong" result (4 (c1)). Nothing clears it on
  one pass, so it cannot flap.
- **As built in (b):** the counts start at zero in every process, are written to `registry_meta` and never read back,
  and `flip_blocked` is a row in the disposable database. That is harmless in (b), where nothing flips. (c1) moves
  both to the history file.
- **Flipped mismatch.** A row that differs while not dirty is rewritten from memory, which is the truth while the
  server runs. It is counted as `repaired` and raised as an alert line and as a health alert. There is no fallback,
  because there is no JSON to fall back to. The compare touches only owners that are in memory. Rows of an owner
  missing from `bots.json` are never touched by it (section 4 (c2)).

**Switch.** Read once at start (new `server/thread-rows-switch.ts`). Precedence:

1. `OMB_THREAD_ROWS=off|shadow` in the environment. This is the local override for self-hosted servers and tests.
   Desktops cannot reach it: the app hands its own environment to the server (`electron/main.mjs:1105-1108`), and an
   app started from the desktop has no shell environment.
2. **The remote flag**, `server/thread-rows/flag.ts`, a `RemoteJsonFile` (`server/announcements/remote-file.ts`). It
   is published on the project's main branch, with a copy bundled in the release and a disk cache, and is off
   together with announcements under `OMB_DISABLE_ANNOUNCEMENTS`. As built it is refreshed on a timer of its own (a
   random moment in the first minute after the server listens, then hourly, give or take five minutes), as well as
   when a page asks, so a Cloud nobody opens still gets it; it is the same anonymous GET to the same host, and a failed
   one keeps the copy on disk. A published copy must carry an `updatedAt` newer than the copy bundled in the release,
   or it is ignored. Its shape is `{ updatedAt, rowsOff: string[], flipHold: boolean }`: the versions that must run
   with rows off, and a hold on every flip. Name versions explicitly; `"*"` (every version) is accepted as an emergency
   stop, and stage (d) must ignore it, as any switch, for a flipped folder. It can only lower what a release does: read
   at start, and a refreshed copy that turns rows off for the running version stops them at once (no restart); it never
   turns them on in a running server. It reaches desktops, self-hosted servers and Clouds alike.
3. The release default: `shadow` in (b), (c1) and (c2). From (c1) it applies to unflipped folders only.

**From (c1): the folder's state is decided first, and the switch second.** As built in (b), the store asks the switch
before it looks at the folder, and a refreshed flag that says off retires the registry of a running server. On a
flipped folder either would leave the store with a JSON-only registry: it would read `bots.json` without threads and
invent one per bot. So at start the server looks at the database (`user_version`, `layout`) and at the records
(`threadsIn`) before it reads `OMB_THREAD_ROWS` or the flag. For a flipped folder:

- `OMB_THREAD_ROWS=off` is ignored, with one log line;
- `rowsOff` is ignored, whether it names the version or says `"*"`;
- a refreshed flag never retires the registry of a running server.

A test starts a flipped folder under each of the three and expects every thread.

**From (d): the flag stages the flips.** `flipHold` is parsed in (b) and used nowhere. The flag's shape becomes
`{ updatedAt, rowsOff: string[], flip: { hold: boolean, installs: string[], percent: number } }`.

- A folder may flip when `hold` is false and its install id is listed, or a hash of its install id falls under
  `percent`.
- The copy bundled in the (d) release says `percent: 0`. A later release raises the bundled value once the fleet has
  flipped. This is the one place where a published flag allows more than the release does on its own; the release is
  built to flip, and the allowance only sets the pace.
- **A folder flips only in a process that fetched the flag successfully within the last hour.** Never at start, and
  never on a cached or bundled copy: at start the server has only the copy on disk, which can be days old on a
  desktop that was closed.
- An install that never fetches the flag (`OMB_DISABLE_ANNOUNCEMENTS`, no network) does not flip until a release whose
  bundled copy allows it. `OMB_THREAD_ROWS=flip` lets a self-hosted operator allow one folder by hand.

On Clouds, the Admin has no per-Cloud environment field: `spec()` builds a fixed environment, and on one provider any
environment change rebuilds the server. The owner's working answer is that the remote flag is the switch for Clouds
too, and the per-Cloud plumbing in the Admin is **waived** (section 7).

**Also in (b):** the files and lists of section 6, the doctor check, `SECRET_FILES`, the sentinel fingerprint, the two
`close()` call sites, and `server/bot-box/env.test.ts`.

### (c1) Compare — the next release, `DATA_FORMAT` 2/2

No flipped-folder code. It gives the later gates their numbers, closes the backup gaps, and puts the fences in place
while the rows are still a copy.

**Load-compare.** Threads always come from the JSON. As built in (b), a start trusts a stored identity that matches
the file and does not read the row texts at all; only the verifier reads them later, and it compares with memory, not
with the file. A torn raw copy of the database (copied file by file while it was written) can carry an identity row
that matches the file while its rows do not, so that is not enough to flip on. From (c1):

- At load, the registry keeps, per owner and per thread, a hash of the text of the file **as read**, before the
  store repairs or saves anything. (The store saves in its constructor, and the rows start five seconds after the
  server listens; by then the text itself is let go of.)
- After the server listens, in slices of 5 ms, it reads every row **as it was at open**, before any rebuild, and
  compares texts, order and counts. It never takes the stored identity as proof of the texts.
- One of three results is recorded in `registry-history.json` before anything is repaired:

| Result | When | Effect |
|---|---|---|
| **clean** | the stored identity equals the file's, and every text, order and count is equal | counts toward a flip |
| **behind** | the stored identity differs from the file's | Expected after an unclean stop: rows are committed a turn after the file, at `NORMAL`. The rows are rebuilt. Not an alarm, and not clean. |
| **wrong** | the stored identity equals the file's and something differs | The alarm. The rows are rebuilt, `flip_blocked` is set, and the health report says so. |

- A "behind" after a clean stop is a bug and is reported as one.
- A compare that runs after a rebuild is always equal, so it never counts as clean.
- The same pass runs the list query of section 2 and compares its answer with the list memory gives.
- `flip_blocked` is cleared by three clean starts in a row and seven days without a "wrong".

Rows never replace the JSON here.

**`mayDiscardRows(dataDir)`** is the one check that says whether the rows are a copy. Stage (b) has six paths that
delete or rebuild rows on their own, and each is right only while the rows are a copy:

| Path in stage (b) (`server/registry-rows.ts`, `server/registry-verify.ts`) | What it does |
|---|---|
| `open()` | a damaged file is deleted and made again |
| `failed()` | a write error that looks like damage deletes the file |
| `sameFile()` and `reset()` | a changed inode deletes the file; inode numbers are not stable on every file system |
| `rebuild()` | `DELETE FROM threads` when the `backfill` row is not `done` |
| `rebuild()` and `flush()` | rows of an owner missing from the file are deleted |
| a verifier repair | rows of an owner missing from memory are deleted |

Every one of them asks `mayDiscardRows` first. It answers no when the database's `user_version` is 3 or its `layout`
is not `json`. When the database cannot be read at all, it looks at the files: every record inline and none with
`threadsIn` means the rows are a copy, and the database is moved aside (never deleted) and built again. Anything else
is no.

**Also in (c1):**

- `user_version` 2 and the schema of section 2;
- the switch order of 4 (b): the folder's state first;
- `readRegistryFolder` and the workspace backup materialize threads; the Cloud stage copies a matched set (section 6);
- `registry-history.json` and the health fields (section 7);
- A3 and A4;
- the shared list rule, derived settling, the delete behaviour and the purge queue of section 13.

**Rolling back from (c1) to 0.1.198:** it finds `user_version` 2, runs with rows off and leaves the file alone.
Nothing is lost. Going forward again finds a stale identity and rebuilds.

### (c2) Reader — after gate 1, `DATA_FORMAT` writes 2 / reads 3

This release can run on a flipped folder, which is what makes the flip safe to roll back. It flips no folder. On a
flipped folder it reads and writes exactly as (d) does (decision 2): the Admin's rollback of a flip lands here, so
this is the code that must already have run.

**The flipped registry is its own class.** Stage (b)'s `RowRegistry` writes the file first, commits rows in a later
turn of the event loop, and never throws. A flipped folder needs the opposite: rows committed, durably, inside the
save, and a throw on failure. So the (b) soak proves the diff (`plan`) and the texts, and nothing about the order a
flipped folder depends on. The flipped class shares the diff and the texts with `RowRegistry` and nothing else: no
deferred flush, no reopening in a later turn, no reset. After a maintenance close, a save opens the database before it
returns, or throws. A test scans its source for `removeRegistryDb`, `DELETE FROM threads` and a delete of an owner's
rows outside a person's command.

**Which copy wins is decided per file.** The marker is not part of this decision.

| The file's records | The database | Threads of that file's owners come from |
|---|---|---|
| `threadsIn`, no `tasks` | `flipping` or `rows` | rows |
| `threadsIn`, no `tasks` | missing, damaged, unknown version, or `json` | nothing: stop with the recovery choice |
| `tasks`, no `threadsIn`, hash equal to `flip.hashes` | `flipping` | Rows. They are equal after a crash, and newer in a process that lived on after a failed step. The flip goes on. |
| `tasks`, no `threadsIn`, any other hash | `flipping`, `flip.marker` not set, and the marker file still below 3 | The JSON: an older release wrote it after the flip began, while the marker still said 2. Rows are rebuilt, `layout` returns to `json` and `user_version` to 2, the marker stays 2, and the flip starts over later. This is decided as the marker is stamped at a start, before the re-stamp below; a release that instead goes on from the rows writes marker 3 and commits `flip.marker`, so rows it writes afterwards can never be handed back. |
| `tasks`, no `threadsIn`, any other hash | `flipping`, `flip.marker` set | Rows: no older release can have run, and rows may have been written since. The file is kept as a copy. |
| `tasks`, with or without `threadsIn` | `rows` | Rows. The file is kept as `…unaccepted-<time>` and counted. An older release that rewrote a flipped file leaves this. A thread in the file whose id has no row at all (made on that older release) is imported as a new row. |
| `tasks`, no `threadsIn` | none, or `json` | the JSON |

A folder is **flipped** when its database says `flipping` or `rows`, or any record carries `threadsIn`. The flip
writes `threadsIn: { generation: N }` on every bot record and every room record other than direct-message rooms.

A flipped folder found with a marker below 3 has marker 3 written again, with a log line, before any store opens. That
covers a file-sync tool bringing back an old `data-format.json`, a folder copy that left it out, and a hand recovery
from the Admin's pre-update copy. A record with `threadsIn` never takes the "JSON wins" path.

**A row whose record carries `deletedAt` is not loaded** (section 13). The purge job runs for it, and the compare
does not count it as extra. The reader release ships this reading side, so that a rollback from the flip release never
shows a deleted conversation as live.

The review proposed "any record lacks `tasks`" as the third piece of evidence. That was changed to the explicit field
after checking the code:

- Records without `tasks` are normal input that today's load repairs: legacy bots (`server/store.ts:474-486`), rooms
  (`:444-455`), and hand-written folders in tests (`electron/clean-workspace.node-test.mjs:307` writes
  `[{ id: "nova" }]`, and `server/sentinel/testing.ts:24` writes its own).
- Taken as evidence of a flip, such a folder would stop for want of a database it never had.
- `threadsIn` is present on every record a flip wrote and on no other record, so it gives the same protection without
  that false alarm.

**Unflipped folder.** Load-compare, as in (c1). Rows never replace the JSON.

A damaged `registry.db` is moved aside and rebuilt, after `mayDiscardRows` says the rows are a copy. One with an
unknown `user_version` is left alone, and the server runs switched off. Both are safe, because the JSON is complete.
Rows of owners in neither file are deleted, but only when both files parsed.

**Flipped folder: opening the database.** `registry.db` is opened **without create** and is **never deleted**.

When the database is missing, damaged, fails `quick_check`, or has an unknown `user_version`:

- **Every bot and non-direct-message room record carries `tasks`, and none carries `threadsIn`: the JSON wins.**
  As built in the reader release, such a folder is not flipped by any of the three signs (`layout`, `threadsIn`, a
  readable version-3 database), so the unflipped code takes it: the JSON is read, a damaged database is moved aside
  and the rows are made again from the files by the stage (b) backfill. The flipped class never creates a database.
  (The design first had the flipped class create and import here; that left the folder flipped, against the next
  sentences.)
  This is what a workspace restore leaves. A restore keeps the destination's `data-format.json` (it is excluded and
  kept in place), drops `registry.db*`, and writes every record inline in the format-2 shape, without `threadsIn`
  (section 6). A damaged database is moved aside to `registry.db.damaged-<time>` first, never deleted.
  Such a folder is unflipped at marker 3: the JSON is its truth again, older releases stay out, and it flips later
  under the usual conditions.
  **The import is all or nothing:** its last commit writes `backfill: done`, and a load that finds rows without that
  row treats the database as missing. A crash during the import therefore starts it again from the files and never
  loads half of the threads.
- **Anything else: the server stops**, with one plain line and a recovery choice (below).

**Flipped folder: loading.**

- **Bot and room records** come from the files, the only copy of them.
- **Threads** come from rows, for every owner.
- **A tombstoned owner** (deleted by a committed save whose JSON write never landed) is ignored. Its record is dropped
  at the next JSON write.

**The hash check covers every file, with tasks or without.**

- **Accepted:** a file whose folded hash is in that file's `history` (the last 8 hashes, `pending` or `accepted`).
  - The history is what makes a power cut harmless. On Windows a rename is not made durable by a folder sync, so a
    power cut can bring back the file from before the last rename. That file's hash is one entry back in the history.
  - Likewise for a rename that failed after its pending hash committed, and for the gap before a pending hash is
    promoted.
- **Unknown hash** (a file-sync tool, a hand edit, an old copy put back):
  - the rows win for threads and the records are taken from the file;
  - the file is kept as `bots.json.unaccepted-<time>` (or `groups.…`);
  - a loud log line is written and `unacceptedFiles` is counted in the doctor and the health report;
  - the server starts, unless there is evidence the rows are older (below). The copy is made only then, and only once
    per distinct content, so a service that restarts in a loop leaves no pile of copies;
  - a file without inline threads is then used as it is, so its hash is added to the history as accepted: a later
    start makes no second copy, and the Cloud stage's matched set (section 6) can be made. A file with inline threads
    is written again without them, as below.

**Evidence that the rows are older than the files** stops the server. Any of these counts:

1. **A missing active thread.** A bot record, or a non-direct-message room record, names an active `threadId` that has
   no row at all, and the owner is not tombstoned. A row with `deletedAt` counts as present: the thread was deleted by
   a person, and the bot takes `nextOpenThread`. A direct-message room has no rows by design, so it is
   exempt. The deleted row covers an active thread deleted by a save whose rename a crash or power cut undid.
2. **A newer record.** The highest `threadsIn.generation` among the records is above the database's `generation`. A
   record is written right after the commit whose generation it carries, so a database below it is a copy from before
   that write.
3. **A newer generation file.** `registry.generation` names this database's `database_id` with a generation above the
   database's. Evidence 1 and 2 see only commits that changed a record; this one sees row-only commits too: a thread's
   permission fields, a title, a deletion of a thread that was not active. A database put back from an older copy, or
   one that lost its WAL, is caught here even when `bots.json` has not changed since. A file naming another database
   (a create-and-import after a restore replaces it) or no file at all is not evidence; the file is written again at
   the next commit.

   How fresh the file is:
   - **A commit that changes a permission field** (`approvalMode`, `autoApprove`, `alwaysAllow`, on a thread or a bot)
     writes the file and syncs it before the save returns: one more sync for those saves. A revoked permission
     therefore always leaves evidence that an older database cannot pass.
   - **Every other commit** writes it without a sync. A power cut can leave the file behind the database by the
     system's write-back delay (about 30 s), which only weakens the check; it never stops a current database. Losing
     those last row-only changes would take that power cut *and* an older database at the same start.

**Transcripts without rows are counted, not a stop.** `transcriptsWithoutRows` counts threads in `messages.db` that
have no row, are not tombstoned, and are not in the orphan baseline. It goes to the doctor and the health report as an
alert. It is the only signal for an older database when `bots.json` hasn't changed since (a routine run's thread has
a transcript and no row). It is not a stop, because this design has not verified that every transcript belongs to a
registry thread: callers of `appendMessage` and `importTranscript` outside bot and room threads have not been audited.
- **The orphan baseline:** the transcript-only thread ids already on disk, recorded as `orphan` tombstones at flip
  step 1 and again at the create-and-import after a restore.
- **Cost:** one covering scan of `messages_thread`, about the 33 ms the audit measured for a similar scan at 200,000
  messages, at the start of a flipped folder only.
- **Owner question:** whether to audit those callers and make this a third stop.

**Rows whose owner is in neither file and not tombstoned** are kept, never deleted, and not loaded. They are counted
as `orphanOwners` in the doctor and the health report. The doctor offers to put the records back from
`bots.before-rows.json` or a registry copy, or to remove the rows after a confirmation. This is how an older
`bots.json` with a newer database ends: the newer bots' threads wait, untouched, for a person.

**The recovery choice when the server stops.** (As built in the reader release.)

There are two kinds of stop, with two exit codes:

- **Try again (exit 74).** The database is locked by another program, the folder cannot be written, the disk is full,
  or something unexpected failed while loading. Nothing is wrong with the data, the line says so, and no recovery
  choice is offered: restoring a copy over a healthy database is exactly the loss this design exists to prevent. Only
  SQLite's own verdict (not a database, malformed, a failed `quick_check`) counts as damage. A service manager starts
  the server again. A lock, a read-only folder and a full disk are tried again for as long as they last. An
  unexpected error on three starts in a row (the same error or another) is not passing: from the third it exits 78, still with
  no choice offered, so a service does not restart on it for ever (owner decision). The project's own launcher
  (`server/restart.ts`) restarts on neither code; under it a stop ends the launcher, and whatever runs the launcher
  (a container's restart policy, a person) decides.
- **Needs a choice (exit 78).** The database is missing or damaged, or the folder's own evidence says the rows are
  older. The service units this project writes carry `RestartPreventExitStatus=78`, so the stop is not looped. A
  supervisor that restarts regardless finds each restart harmless: the same stop record is kept, and nothing is copied.

Every stop is written to **`registry-stop.json`** (0600, excluded from backups) on every kind of install:
`{ id, at, reason, detail, gap?, choices, applying?, failed? }` (`failed`: the last choice asked for this stop that
could not be applied, for the page that asked). `choices` lists only the choices that can work on this folder
now. A choice is applied only against the stop it answers, named by `id`, and the record is removed when it is done,
so a choice acts once: nothing left in an environment or a script can act on a later stop, or on a folder that never
stopped. `applying` marks a choice that has started; a start that finds it finishes it before anything opens. When
the finish fails, the record keeps the choice (it is never replaced by a new stop) and offers its undo. A record whose
started choice this folder cannot have started (the stop did not offer it, or the folder is unflipped and holds
nothing that choice moved aside) is dropped with nothing changed.

Before either file is loaded, every check that can stop the start is made for both files with nothing written, so
"nothing was changed" is true of every stop.

- **Self-hosted servers and Clouds:** `openmausbot doctor --data --recover registry-keep-rows` (or
  `registry-restore-copy`, `registry-before-rows`, `registry-take-inline`). The plain line names the ones that can
  work. It is never one of the doctor's safe fixes: the doctor's own run at a start and a plain `--fix` change nothing.
- **Desktop:** the boot-failure page shows the reason and one button per choice (PR 15). A button restarts the server
  once with `OMB_REGISTRY_RECOVERY=<choice>:<stop id>`.

| Reason | Choices, each only when it can work |
|---|---|
| A started choice that could not be finished | "Undo the choice" (`put-back`): every file that choice named `.aside-<time>` goes back to its place, the database's log before the database; what stands there now is moved aside in turn. An undo must be possible from the product, not only from a terminal (owner decision). It is offered only by the stop record that carries the started choice, and the recovery call itself refuses it otherwise. |
| Database missing, and a finished choice moved a database aside at some earlier time | Not a choice the stop offers, since that set may be weeks old. The line gives its date ("puts back the conversations as they were on <date>; newer ones are not shown") and `openmausbot doctor --data --recover registry-put-back` puts it back. |
| Database missing, damaged, or a copy from before the flip | "Restore the newest saved copy": a sound copy exists in `registry-backups/` (checked with `quick_check`, version 3, a flipped layout), preferring one whose history holds the current file hash. Nothing makes these copies before the flip release, so until then the choice is not shown. "Start from the last full copy": `bots.before-rows.json` exists and is whole (and `groups.before-rows.json` when `groups.json` is flipped). "Start from the threads in bots.json": every record still carries `tasks` (an older release rewrote the files); the flipped marks are taken off and the folder is unflipped again. |
| Evidence that the rows are older | "Keep the threads as they are" (threads newer than the rows are not shown; the files are written again to match, and an active thread without a row is made again around its messages by the start's own repair); "Restore the newest saved copy" as above |
| A registry file that does not read as a list, or is missing while its rows exist | none: the doctor's `registry` check puts back a whole copy an interrupted save left, or the file comes from a backup |
| A database from a newer version | none: install that version |

  **A choice moves aside, never deletes.** What it replaces is renamed in the data folder as `<name>.aside-<time>`:
  the database with its log and shared memory together, under names SQLite opens as one database
  (`registry.db.aside-<time>`, `…-wal`, `…-shm`), since with automatic checkpoints off the newest commits are in the
  log. No database is ever put at `registry.db` while a log is beside that name. Each choice can be run again from any
  point it was interrupted at. It rewrites `registry.generation` for the database it leaves in place, with `accepted`
  and what it answers (`for`: the stop's reason, or `restore-copy`). The acceptance covers that and nothing else:
  "keep" pressed for newer files does not also accept a missing open conversation found afterwards (the start asks
  again, and the two acceptances add up); a copy a person restored is accepted whole. Owner question 3.

  **Restoring brings deleted conversations back.** Every choice that goes back to an older state (a saved copy, the
  copy from before the flip, the threads inside the files) shows conversations deleted since then again, empty, because
  their messages are already gone. Each such choice says so.

  **Set-aside files are kept.** Nothing prunes `.aside-<time>` or `.unaccepted-<time>` files in this release; the
  doctor reports their count and size.

- The server applies a recovery choice before it opens the database: an open database cannot be moved on Windows.
- A doctor choice runs only while it holds the folder lease, so never on a running server.
- **A stop on evidence 3 states the gap** ("the database is N changes behind the last one this folder recorded").
  This is what an honest restore by a file-level backup tool looks like: the database, its log and
  `registry.generation` are copied at different moments.

**Folders that do not flip:**

- a folder with duplicate thread ids, until a repair has run (to be designed if the fleet count is not zero);
- a folder on a network mount or inside a synced folder, as the lease code detects it: a database and its log that
  sync separately are a torn truth (decision 5);
- a folder with less free space than three times its two files plus the database.

The doctor and the history file say which rule holds a folder.

**Writing a flipped folder.** There is one order, and the reader release and the flip release use the same code. The
reader never writes threads inline again: no release reads them (format-2 readers are refused by the marker), and it
would cost a whole file per thread change in exactly the state a rollback creates. The order depends on what the save
changed:

- **Only rows changed** (any thread field, a create that does not activate, a thread deletion): one `FULL` commit with
  the rows, the thread tombstones of a deletion, and `generation + 1`, then `registry.generation` is rewritten (and
  synced when a permission field changed, evidence 3). A failure of the commit throws, and `commitRegistryChange`
  restores memory, as with a failed `bots.json` write today. The JSON is not touched. A commit is atomic, so a failed
  one leaves no effect to undo. After the commit nothing may fail the save: an unsynced write of
  `registry.generation` that fails is counted and logged, never thrown. A synced one that fails (a permission change)
  is put back by a compensating commit from the same undo data, and then the save throws; if that commit fails too,
  the change stands and the save does not throw, so memory and rows never disagree.
  - A deleted thread keeps its row, with `deletedAt` (section 13), and so does any thread that leaves its owner's
    list. Only an owner a person deleted has its rows removed, under its tombstone. An owner that leaves the list
    any other way keeps its rows (`orphanOwners`).
  - The generation is read and raised inside the transaction, and never goes down: undoing a save raises it again.
  - A bot's record is written without the fields copied from its active thread (section 3), so a turn's cursor or a
    read mark is a row write and nothing else.
- **A record changed.** That covers settings, bot-level `approvalMode` and `alwaysAllow`, sections, the active-thread
  pointer, an owner created or deleted. In order:
  1. **One `FULL` commit.** It holds:
     - the rows;
     - the owner tombstone of a deletion, with that owner's rows deleted in the same commit;
     - for a created owner, the removal of any tombstone with its id. `createGroup` accepts a caller's id
       (`server/store.ts:795`), so a re-created room must not stay hidden;
     - `generation + 1`;
     - a `pending` entry in `history` for the hash of the new text, for each file the save writes (a batch can change
       a bot and a room). The new text's records carry this generation in `threadsIn`;
     - **the `undo` record:** one pending hash per file, the previous text of every row and every record this commit
       changed (or "absent" for one it created), and every tombstone it added or removed. The previous texts come from the registry's own cache
       of what it last committed.

     Then `registry.generation` is rewritten, as for a row-only commit.
  2. **Rename** the JSON file, then sync its folder (POSIX; Windows has no folder sync, which the history covers).
  3. **On success:** a small commit marks the pending entry `accepted` and deletes `undo`. It is promoted only after a
     rename that succeeded, and never overwritten: a later pending hash is a new entry.
  4. **On a failed rename:** a compensating `FULL` commit applies `undo` (the previous row texts back, created rows
     deleted, the tombstones as they were), removes the pending entry and deletes `undo`. Then the save throws, and
     `commitRegistryChange` restores memory. `jsonWriteFailures` is counted in the doctor and the health report, so
     repeated failures are never silent.
  5. **If a later step fails while `undo` is outstanding** (the accepting commit after a good rename, or the
     compensating commit after a bad one): the server logs loudly and `undo` stays committed. Before the next commit
     of any kind, and at the next start, the server hashes each file named in `undo` and compares it with that file's
     pending hash:
     - **every file equal:** the renames happened. The entries are accepted and `undo` is deleted. Memory is already
       right. Applying `undo` here would be wrong: it would bring back a deleted bot's rows under no record, or remove
       the row a record now points to;
     - **no file equal:** no rename happened. `undo` is applied and deleted, and the save throws if it has not yet;
     - **some equal** (a save that writes both files, and the second rename failed): the file already renamed is
       written back from the previous record texts in `undo`, and then `undo` is applied. If that fails too, the
       server stops with one line, and a start resolves it the same way.

     A second record save never commits while an `undo` is outstanding.

  **An `undo` found at start.** Before any thread loads, the start compares each file's folded hash with its pending
  hash in `undo`, as step 5 does. For one file:
  - **the same:** the rename happened and only its acceptance was lost. The entry is marked `accepted` and `undo` is
    deleted;
  - **different:** the rename did not happen, or a power cut undid it. One `FULL` commit applies `undo`, as step 4
    does. The save was never acknowledged, or (a power cut after a rename on Windows) its rename was never durable, and
    that same power cut would undo it today too.

  So a crash between steps 1 and 2, or after a failed compensating commit, leaves no effect after the next start: a
  deleted bot is back with its threads, and a created and activated thread is gone again.
- **Housekeeping JSON writes** (re-stripping inline threads, dropping the copied active-thread fields) are not part of
  a person's save. Their failure is logged and retried, and never thrown.

**Errors loading rows escape the `Store` constructor.** Today
`try { this.bots = this.registry.loadBots() } catch { this.bots = [] }` (`server/store.ts:291-299`) would turn a row
error into zero bots, and the next save would overwrite `bots.json`. Row load errors, and every stop above, throw a
`RegistryLoadError` that this catch re-throws. `server/index.ts` prints its one line (and, on a desktop, writes
`registry-stop.json`) and exits, as `dataFormatAtStart` does.

**Neither the marker nor the switch decides where threads come from.** In a flipped folder, `off` cannot keep
`registry.db` shut. The rules above decide each owner. This is what prevents the failure in `server/store.ts:474-486`,
which would invent a fresh empty thread for each bot and save it.

**Also in (c2):**

- `readRegistryFolder` reads flipped folders (the materializing itself is in (c1));
- the doctor gets "restore registry copy" and "keep rows / take bots.json" fixes;
- tests move behind `server/testing/registry.ts`;
- scripts are updated.

### (d) The flip — after gates 2 and 3, `DATA_FORMAT` 3/3

`DATA_FORMAT.writes = 3` now means "may leave a folder in format 3". Start stamps the marker at
`max(marker, 2)`, not 3: `dataFormatAtStart("stamp")` passes `writes: 2` for an unflipped folder. That keeps the marker
in step with the folder.

**When a folder flips.** All of these must hold, checked in the same turn:

- the flag allows this install, and was fetched in this process within the last hour (4 (b));
- `registry-history.json` shows three clean load-compare starts in a row, the last in an **earlier** process, and no
  "wrong" result for seven days. So a folder never flips in the session that backfilled it;
- on a desktop or a self-hosted server, the folder has run seven days on a flip-capable release. People who go back
  to an older release do it in the first days, and nothing can add recovery buttons to a release already shipped;
- the backfill is done, there are no duplicates, `flip_blocked` is empty, and none of "folders that do not flip"
  applies;
- no thread is busy, no batch of saves is open, and no maintenance freeze, move or pending restore is active.

A desktop that jumps from 0.1.195 straight to (d) therefore backfills on one start and flips days later.

**The flip** is one synchronous function: no `await` and no yield from step 1 to step 6. JavaScript runs one thing at
a time, so no save, backup, export or move can land between steps. Every write in it is synchronous: the rows through
`node:sqlite`, and the marker and renames through `writeFileAtomic` and `renameWithRetry`. It runs when the server is
idle, never on the way to listening. Its length is recorded; the estimate at 11,168 threads is 100 to 200 ms,
unmeasured.

1. **Make the rows equal memory.** Flush waiting `later` saves. Write a whole pass of both files. Run the row flush
   now, not in a later turn. Go on only if it answered "done", no sliced job is queued, no file is stale and each
   stored identity equals its file's hash. Otherwise leave, and try in a later process. (Stage (b) has no dirty set
   to commit: it has files it owes rows for, and a flush that may answer "deferred".)
2. **Copy** `bots.json` and `groups.json` to `bots.before-rows.json` and `groups.before-rows.json` (0600, synced).
   Each copy records the hash it had.
3. **One `FULL` commit that makes the database say it is flipped.** The connection switches to `FULL` first. The
   commit holds `layout = "flipping"`, `user_version = 3`, `flip` (the two hashes, the thread count, the time), each
   file's `history` seeded with its current hash as `accepted` and the new text's hash as `pending`, the orphan
   baseline (transcript-only thread ids, as `orphan` tombstones), and `generation + 1`. From here no older code
   touches the database, and the per-file rules of 4 (c2) pick the right copy whatever happens next. The new texts
   are whole, with no `tasks`, with `threadsIn` on every record, and with bot records that leave out the copied
   active-thread fields.
4. **Write `data-format.json`** with format 3, sync it and its folder, and commit `flip.marker = true` (the field
   `marker: true` inside the `flip` row, which is what the reader release looks for). That row tells
   a later start that no older release can have written the files since.
5. **Rename** both new files into place and sync their folder.
6. **Commit** `layout = "rows"` and mark both entries `accepted`. Record the flip, with the thread counts before and
   after, in `registry-history.json`.

**A step that fails while the process lives** (a full disk, a rename that a scanner blocks past the retries):

- **Steps 1 and 2:** nothing has changed. Leave.
- **Step 3:** the commit did not happen. Leave.
- **Step 4** (the marker write, or its commit)**:** one commit undoes step 3 (`layout = "json"`, `user_version = 2`, `flip` removed), and the server leaves
  the flip. It must not go on writing only rows while the marker says 2: an older release would be let in on a stale
  inline file, and its save would win over every row written since. If that commit fails too, the server exits, and
  the next start goes on from "after step 3".
- **Steps 5 and 6:** the folder is flipped and its marker is durable. The server goes on, writing rows through the
  flipped registry, and finishes the remaining steps at the next idle moment and at the next start.

**Resuming.** A folder found with `layout = "flipping"` (a crash after step 3, 4 or 5) carries on from the first step
it has not finished, right after its rows load. The conditions above do not apply there: that folder's rows are
already the truth.

A crash or a power cut leaves one of these states:

| State | Marker | `layout` | Files on disk | Next start |
|---|---|---|---|---|
| After step 1 or 2 | 2 | `json` | inline (step 2: plus the before-rows copies) | Unflipped: the JSON wins. Nothing is lost; the copies are made again at the next flip. |
| After step 3 | 2 | `flipping` | inline, hash equal to `flip.hashes` | flipped by the database; marker written; go on from step 4 |
| After step 3, then an older release ran and saved | 2 | `flipping` (version 3: the older release left the database alone) | inline, another hash | The JSON wins for that file. Rows are rebuilt, `layout` goes back to `json`, and the flip comes later. |
| After step 4 | 3 | `flipping` | inline, hash equal | rows win; go on from step 5 |
| During step 5, between the two renames | 3 | `flipping` | `bots.json` new (pending), `groups.json` inline with an equal hash | rows for both; rename `groups.json`; step 6 |
| After step 5 | 3 | `flipping` | both new (pending) | rows win; step 6 |
| After step 6 | 3 | `rows` | new | flipped |
| The marker write (step 4) failed, process alive | 2 | `json` again (step 3 undone) | inline | unflipped; a later process tries again |
| A rename or the last commit failed, process alive | 3 | `flipping` | inline with an equal hash; rows newer | Rows win. No restart is needed: the remaining steps run at the next idle moment. |
| After step 6, a power cut undoes the renames (Windows: no folder sync) | 3 | `rows` | old, threads inline, hash accepted (in the history) | Rows win. The file is kept as a copy and the records are written again without `tasks`. |
| Marker brought back to 2 after the flip | 2 | `rows` | new | flipped by `layout` and `threadsIn`; marker 3 written again |
| Database put back from an older copy after the flip | 3 | `rows`, older | new, with a higher `threadsIn.generation`, or naming an active thread the copy lacks | evidence that the rows are older: stop with the recovery choice |
| Database put back from an older copy, no evidence | 3 | `rows`, older | file hash unknown to that copy | rows win, the file is kept as a copy, `unacceptedFiles` and `transcriptsWithoutRows` raised as alerts |
| Database missing after the flip | 3 | — | new, with `threadsIn` | stop with the recovery choice |
| A workspace restore into a flipped folder | 3 | — (dropped) | materialized, inline, no `threadsIn` | The JSON wins. Create the database and import (seeding `history` with the restored files' hashes and the orphan baseline). The folder is unflipped again at marker 3, and flips later under the usual conditions. |
| A restore into a flipped folder, then a crash during the import | 3 | none, or rows without `backfill: done` | inline, no `threadsIn` | the JSON wins; the import starts again |
| `bots.json` brought back from before a bot was added (database newer) | 3 | `rows` | an older hash still in the history, or unknown | the newer bots' rows are kept as `orphanOwners`, never deleted |
| A record save crashed between its commit and its rename | 3 | `rows` | old (accepted); rows newer, pending entry and `undo` committed | the file's hash differs from `undo`'s pending hash: `undo` is applied in one commit, so the rows, tombstones and history are as before the save (a deleted bot is back), then the load runs |
| A record save crashed after its rename, before the commit that accepts it | 3 | `rows` | new (pending) | the file's hash equals `undo`'s pending hash: the entry is accepted and `undo` deleted |
| A record save whose rename failed | 3 | `rows` | old | the compensating commit applied `undo`, and the save threw |
| A record save whose rename failed and whose compensating commit failed too, then a restart | 3 | `rows` | old; rows newer, `undo` committed | as the first row: `undo` is applied at start, so the failed save leaves no effect |
| A Cloud backup staged between a record commit and its rename, then restored | 3 | `rows` (the snapshot) | old (its hash is in the snapshot's history); snapshot holds the pending entry and `undo` | the same as the first row: `undo` is applied, and the restore holds the state from before that save |
| Database put back from an older copy, or its WAL lost, after row-only commits | 3 | `rows`, older | unchanged since (hash accepted) | `registry.generation` names this database with a higher generation: evidence 3, stop with the recovery choice |
| `registry.generation` missing, torn or naming another database | 3 | `rows` | any | not evidence; the file is written again at the next commit |
| A record save: the rename worked, the accepting commit failed, process alive | 3 | `rows` | new (pending) | before the next commit the file's hash equals the pending hash: accepted, `undo` deleted |
| A save that writes both files: the first rename worked, the second failed | 3 | `rows` | one new, one old | the first is written back from `undo`, then `undo` is applied |
| An older release ran on a flipped folder whose marker was lost | 2 or none | `rows`, version 3, untouched | rewritten with one inline thread per bot, `threadsIn` kept | Rows win. The file is kept as a copy and the marker written again. Settings from the file are kept, and a thread made there (no row with its id) is imported. |
| A database snapshot from before the flip with files from after it | 2 or 3 | `json` | `threadsIn`, no `tasks` | stop with the recovery choice; the Cloud stage's check (section 6) keeps this pair from being made |
| A file-level restore of the whole folder | 3 | `rows` | any | often evidence 3 with a small gap: the stop names the gap and marks "keep" as the usual answer |

**After the flip:**

- The write order is the one in 4 (c2). A failed row commit throws. A failed rename after a record change throws after
  its compensating commit. A housekeeping rename never throws.
- The startup repair changes: a bot whose `threadId` has no row (and no evidence that the rows are older) takes
  `nextOpenThread` of its rows. Only a bot with no rows at all gets a fresh thread.
- A start that finds `layout = "rows"` and a file whose records carry `tasks` keeps that file as a copy and writes
  the records again without them.
- `registry.db` is copied daily, while idle, to `registry-backups/registry-<date>.db`; three copies are kept. The copy
  is made by a child process on a read connection, never by a synchronous `VACUUM INTO` in the server, which would
  stall it. Each copy holds its own `history`, so a later restore of a copy can be checked against the current files.
- No other process takes a write lock on a running server's database. The Cloud stage only reads.

The marker is stamped per folder, at the flip. A folder that never flipped (duplicates, a blocked flip, a hold) stays
at marker 2 and can still be opened by 0.1.195. The Admin must accept a home that reports marker 2 while its image
writes 3 (section 7).

### Releases and gates

The release plan, the gates between stages, the waves of the flip and the stop conditions are in section 14.

The step rule (`dataFormatStepProblem` in `server/data-format.ts`): 2/2 → 2/3 → 3/3 are each allowed, and 2/2 → 3/3
directly is refused. Today the rule is checked against the last **bump**, not the last published release (0.1.188,
0.1.189 and 0.1.191 were bumped and never published). A3 changes that, and ships in (c1). `enableLargeVaultWrites` in
`scripts/record-data-format.mjs` fires only at writes 1 / reads 2, so it never moves 2/3. Gates are measured in days
and counts, not in release numbers; a release that misses one holds the next stage. With a reader already stable, a
stable-to-stable rollback crosses only one step of the rule (CONTRIBUTING.md).

## 5. Migration

**Backfill (from b).** Runs on the first start whose `backfill` is not `done` or whose content hash does not match,
after the server is listening (as built, five seconds after, to miss a fresh boot's health probes). Start is never
held. As built, all of it runs in slices of about
5 ms, one per turn of the event loop: the file's texts and identity (from its last write, or by splitting the text read
at load into records and threads a few hundred kilobytes at a time, never one `JSON.parse` of the whole file), what
the database holds (a page at a time), then `DELETE FROM threads` and one upsert per thread, committed every few hundred
rows so no `COMMIT` is long, and last the `backfill` and `identity` rows. A crash before that last commit leaves no
marker, and the next start runs it again from the beginning: the outcome of one transaction. Running it twice gives
the same rows. Saves while it runs are deferred and flushed right after it (their rows are diffed against what it
wrote). The trusted check of a later start, the rebuild after a changed file, and a verifier repair of one owner run
in the same slices.

Cost: the audit measured 5.5 µs per insert into a bare table, and 110 µs into `messages` (13 indexes and search
triggers). `threads` has two indexes and no triggers, so expect about 10–25 µs per row: 0.1–0.3 s for 11,168 rows.
While it runs, changes only mark rows dirty, and they are written after `COMMIT`.

Rows are not compared and the folder cannot flip until `done`. (The design's per-owner `partial` mode above 50,000
threads is not needed once every step is sliced, and is not built.)

**The JSON changed behind the rows.** In an unflipped folder, a folded hash that differs from `identity` means the
JSON wins and the rows are rebuilt from memory as loaded, diffed per owner in one transaction. That covers:

- a rollback release that ran and was then upgraded again;
- a restore;
- `moved-paths-repair`;
- a doctor fix;
- a hand edit.

In an unflipped folder, rows of owners in neither file are deleted, but only when both files parsed: an unreadable
`bots.json` must never read as "every thread was deleted" (`server/store.ts:289`). In a flipped folder they are never
deleted (4 (c2)).

**Desktop.** Only the server opens `registry.db`, and the folder lease prevents a second server.

- On Windows, a virus scanner or the indexer can hold the WAL for a moment. SQLite's Windows layer retries those I/O
  errors, and `busy_timeout` covers locks.
- An open database cannot be renamed or deleted there. The profile moves and workspace clean-up already stop the
  server first, and the in-process restore and move close it in the maintenance flush.

**Self-hosted.** Same as `messages.db`: the data folder must be on a local file system. The updater copies the whole
stopped volume (`deploy/update.sh:338-341`), so `registry.db` and the JSON travel as one pair.

**Cloud homes.** The same image, with the file on the same volume. Backups and restore points are covered in
section 6. The 10,000-thread proof is in section 11.

## 6. Backups and copies

**What stage (b) built, and what it did not.** Built: the exclusions, the restore's drop of `registry.db*`, the move of
old copies to the safety copy, and the Cloud stage's snapshot of `registry.db`. Not built: materialized threads (the
workspace backup still reads `bots.json` and `groups.json` from disk), and the matched JSON pair in the Cloud stage.
Both are harmless while the JSON is complete. After a flip they are not: a backup would hold records with no threads
and no database, and a restore of it would give every bot one empty thread. **Both are (c1) work, and no folder flips
before they ship.**

| Path | Rule | Stage |
|---|---|---|
| Workspace backup, validator | `forbiddenArchivePath` (`server/workspace-backup.ts:110-113`, `:501`) rejects any excluded name. An archive made by 0.1.195 or (a) on a folder that (b) touched holds a raw `registry.db`. The staging step drops `registry.db`, `registry.db-wal` and `registry.db-shm` entries (and their manifest lines) instead of rejecting the archive. | (a) |
| Workspace backup, contents | `registry.db*`, `registry.generation`, `bots.before-rows.json`, `groups.before-rows.json` and `registry-backups/` are added to `EXCLUDED`, and the copies the server sets aside (`bots.json.unaccepted-*`, `groups.json.unaccepted-*`, `registry.db.damaged-*`) are excluded by name prefix, as `openmausbot-server.lease.*` is today. The team-private filter rewrites only `bots.json` (415-419), and each of these files can hold private threads inline, so none of them may be carried. | (b) |
| Workspace backup, restore | Excluded files are kept in place on restore (`preserved` and `keptInPlace`, 115-121, `:960`). `registry.db*` gets the same treatment as `LIVE_DATABASE_SIDECARS`: dropped, never kept. A restored folder therefore has no database and every record inline without `threadsIn`, which section 4 (c2) imports. Restore keeps the destination's `data-format.json` (it is excluded). That is why "every record inline, none with `threadsIn`" is the rule that allows a create, rather than the marker. | (b) |
| Workspace backup, restore of old copies | `registry-backups/`, `bots.before-rows.json`, `groups.before-rows.json`, the unaccepted and damaged copies, and `registry.generation` are excluded, so a restore would keep them in place. A later recovery choice could then bring rows from before the restore into the restored folder. A restore therefore **moves them into the restore's safety copy**, beside the data it replaced. Each copy also records the hash it belongs to, and "restore the newest saved copy" warns and prefers a copy whose history holds the current file hash. | (b) |
| Workspace backup, threads | `bots.json` and `groups.json` in a backup are always **materialized**, with threads inline, from the `Store`'s memory under the maintenance freeze (`persistedBots`, `persistedGroups` in their format-2 shape). They are not built from files plus a separate database read. Backups carry no marker (CONTRIBUTING.md), so this keeps every backup restorable into 0.1.195, and the team-private filter and restore path rewrites keep working on inline threads. | (c1); a flip requires it. `readRegistryFolder` returns threads inline for a flipped folder, from rows, read-only, and the team-private filter runs on that materialized text (after a flip there is nothing left in `bots.json` for it to strip). Test: a backup of a flipped folder restores into 0.1.195 with every thread, and a team backup of it holds no private thread. |
| Cloud backup stage | `server/cloud-backup-stage.ts:60` snapshots only `SNAPSHOT_DATABASES`. A new list, `CLOUD_STAGE_DATABASES = SNAPSHOT_DATABASES + registry.db`, is used there only, so a workspace backup never picks the file up. **The JSON pair is staged with it** (the stage runs as its own process, so the server's in-memory lock is not available):<br>1. Open a read transaction on `registry.db` and snapshot it (WAL readers don't block the server's writers).<br>2. Copy `bots.json` and `groups.json`.<br>3. Accept the set only if (a) the snapshot's `layout` agrees with the files (`rows` or `flipping` with `threadsIn`; `json` without), and (b) for a flipped set, both files' folded hashes are in the snapshot's `history`. A flipped folder writes rows before its JSON, so a newer JSON shows as a pending hash the snapshot lacks. Check (a) catches a snapshot from just before a flip paired with files from just after it.<br>4. Otherwise retry, up to five times, a second apart. The stage never takes a write lock: a lock would block a synchronous save for as long as it is held.<br>5. Write a `registry.generation` that matches the snapshot (its `database_id` and `generation`) into the stage, so a restore point never pairs the snapshot with a newer generation file.<br>6. **If the folder is flipped and no matched set could be made** (retries used up, or no room for the copy), the stage fails and says so. It never leaves the live database for the tar to pack: that would be a torn copy of the only truth. For an unflipped folder today's rule stands: the live files are packed, and the JSON wins at a restore.<br>**A save whose rename had not finished may be in the set:** its rows, pending hash and `undo` are in the snapshot while the copied JSON is still the old one, whose hash the history accepts. That is allowed. Its restore is the crash state "a record save crashed between its commit and its rename" (4 (d)): the start applies `undo`, so the restored folder holds the state from just before that save, which was never acknowledged when the stage ran.<br>An unflipped set needs only check (a): its JSON wins anyway. | (c1) |
| Admin tar transform and restore points | The Admin's tar transform names the three snapshot databases, so `registry.db` and its WAL would be packed live and torn, and `bots.json` and `groups.json` packed later than the database. It must take all four (with `registry.generation`) from the stage. | Admin, before (d) |
| Admin pre-update copy | Its list has no `registry.db*`, and no `bots.json` or `groups.json` either (a gap today). All six, with `registry.generation`, must be added. | Admin, before (d) |
| Self-hosted updater | Copies the whole stopped volume: already consistent. | — |
| Doctor backups | A doctor fix that touches `registry.db` copies it first, like the registry files. | (c2) |

## 7. Rollback, and what the Cloud Admin must have

| Rollback | What the older version reads | What it loses |
|---|---|---|
| (a) → 0.1.195 | the JSON | nothing |
| (b) → (a) or 0.1.195 | the JSON, complete | Nothing. `registry.db` is ignored, and the backups those versions make carry it raw: the validator fix in (a) makes them restorable later. |
| (c1) → (b) | the JSON, complete; `registry.db` is at version 2, so 0.1.198 runs with rows off | nothing |
| (c2) → (c1) or (b) | the JSON, complete | nothing: (c2) flips no folder |
| (d), folder not flipped → any earlier release | the JSON (marker 2) | nothing |
| (d), folder flipped → (c2) or the soak release | rows plus the bot and room records; it writes exactly as (d) does and flips nothing | nothing while `registry.db` is intact; a missing or damaged database is a stop with the recovery choice, never a delete |
| (d), folder flipped → (c1), (b) or older | refused with the existing one-line message | On a self-hosted server, the updater's copy is the way back, losing everything since the update. `bots.before-rows.json` keeps the last full JSON. A desktop has no copy; reinstalling an older version is refused rather than showing no threads. |

| any flipped folder → 0.1.198 or older, marker lost | the JSON, with no threads; `registry.db` is left alone (version 3) | Changes to thread fields made on the old release. No thread and no message: a thread made there is imported on return. The engine-session sweep on that release may drop sessions of threads it cannot see. |

The Admin's rollback restores no data, which is why its floor exists. So a rollback of the flip release lands on the
reader release running a flipped folder. That path must have run on test Clouds before any real folder flips
(gate 3).

### Before (d) is published

These come from the Admin design and are unverified here.

1. **App A1** (0.1.196): image labels `org.openmausbot.data-format.reads` and `org.openmausbot.data-format.writes` on
   both images. They are set in the image build steps from `declaredDataFormat`, as build labels rather than a
   `LABEL` line in the image file, so the layer cache is untouched.
2. **App A2** (0.1.196): the health report field `dataFormat: { marker: number | null, reads, writes }` in
   `server/cloud-health.ts` `report()`. The Admin's `reportSchema` strips unknown keys, so it is safe to ship first.
   The same release adds `threadRows` counts.
3. **App A3** (merged in time for 0.1.198 to be prepared): `prepare-release.yml` and `data-format.test.ts` check
   `DATA_FORMAT` against the last published release.
4. **App A4**: CONTRIBUTING.md "Clouds need one more step" rewritten to match.
5. **Admin PRs 1–3 deployed:** release facts and the adoption gate; image facts and a reader adopted on demand; the
   floor per Cloud with the provider backstop.
6. The Admin shows a reads-3 release (the (c2) release or later) adopted and past its canary, and `MAX_KNOWN_FORMAT`
   is raised to 3. It is 2 in the Admin's code today.
7. **The Admin's backup lists:** the tar transform takes `registry.db`, `registry.generation`, `bots.json` and
   `groups.json` from the stage, and the pre-update copy has `registry.db*`, `registry.generation`, `bots.json` and
   `groups.json`.
8. **The Admin accepts per-folder markers:** a home that reports marker 2 while its image writes 3 is not an alert,
   and the floor still rises to `writesOf(image)` when an image is sent.
9. **Admin PR 5** (it reads `dataFormat` from the health report) and **PR 6** (restore with data, the only way below a
   floor) are deployed before the second wave of flips. The first bad flip will need PR 6.
10. Once any Cloud has a floor of 3, the Admin itself is not rolled back past its floor PR (its section 4.6).
11. The flip has been rolled back to the reader release, and forward again, on test Clouds (gate 3).
12. Until Admin PR 3 is deployed, no build from the writes-3 branch is pinned to any Cloud.

The per-Cloud switch plumbing (`OMB_THREAD_ROWS` in `spec()`) is **waived**. The owner's working answer is that the
remote flag is the switch for every install, Clouds included.

The thread design no longer asks for a hand-typed `DATA_FORMATS` row. The Admin takes reads and writes from the labels
and the tag file, and keeps the row only as its own second key.

### Notes for the owners of the Admin design

These are places where `rollback-floor.md` must change to match this design:

1. **Per-folder markers mean the marker is not the image's `writes`.** A home on a writes-3 image reports marker 2
   until its folder flips, possibly for good (duplicates, a blocked flip, the remote flag's hold or allowance). Two
   statements are no longer true and should be rewritten:
   - §4.2: "A healthy home on version V has a marker of at least writes(V)".
   - §3.1: "W stamps format 3 before it answers health".

   The floor stays safe because it rises to `writesOf(image)` when the image is sent. A report of marker 2 from a
   writes-3 image must not raise `cloud.machine.data-floor-raised-by-report`, and must not lower anything.
2. **A marker can also rise without a new image:** a folder flips days after its update, and a flipped folder whose
   marker was brought back to 2 writes 3 again. A report raising the floor to the image's own `writes` is normal.
3. **The per-Cloud `OMB_THREAD_ROWS` plumbing is waived.** The remote flag (`server/thread-rows/flag.ts`) is the switch
   for Clouds too, so no Admin PR is needed for it.
4. **Backup lists:** the tar transform must take `registry.db`, `registry.generation`, `bots.json` and `groups.json`
   from the app's backup stage, which stages them as a matching set. The pre-update copy must add `registry.db*`,
   `registry.generation`, `bots.json` and `groups.json`; it has none of them today.
5. **Health fields to read:** `dataFormat: { marker, reads, writes }` (A2), plus `threadRows` counts:
   `repaired`, `permissionRepairs`, `jsonWriteFailures`, `unacceptedFiles` and `orphanOwners` as alerts, and
   `passes` and `mismatches` as plain counts. Stage (b) sends the row and verifier counts only. (c1) adds `layout` and
   `threadRows.history` (starts, load-compare results, passes per day, the last "wrong", `flip_blocked`, and the
   flip's record with thread counts before and after); the alert counts come with (c2).
6. **The allowance is the pace of the flip, not the Admin.** The Admin sends the image; the remote flag says which
   installs may flip. An operator needs to see, per Cloud, whether its folder is flipped (`layout`) next to its
   floor.

## 8. Durability and crash safety

**Today:** a temp file, fsync (a full flush, about 4 ms on the audit host), then rename (`server/atomic.ts`). A crash
leaves the whole old file or the whole new one. The folder is **not** synced after the rename, so a power loss can
undo a rename that already returned.

| Class | Today | Unflipped (b), (c1), (c2) | Flipped (c2) after a rollback, (d) |
|---|---|---|---|
| `now` | whole file fsynced before return | the same; rows commit after it, at `NORMAL`, and a failure there never throws | One `FULL` commit (WAL synced) before return; a permission change also syncs `registry.generation`. When a record changed, that commit also holds the pending hash and `undo`, then `bots.json` is renamed and its folder synced. A failed rename throws after a compensating commit, and `undo` covers a compensating commit that fails too. |
| `pass` | one whole file per `batchSaves` pass | the same, plus one rows commit | one `FULL` commit per pass |
| `later` | whole file within `SAVE_LATER_MAX_MS`; written at a clean exit | the same | one `FULL` commit within `SAVE_LATER_MAX_MS`, with the same exit rule (`flushAtCleanExit`) |

What changes for a flipped folder:

1. **Syncs.** The target table in section 1 has the exact counts. A change that moves the active thread pays 3 syncs
   where today it pays 1. A permission change pays one more, for `registry.generation`. Every other thread change pays
   1, as today, but writes about 64 KB instead of 10.7 MB.
2. **More durable on power loss.** The rename of `bots.json` is followed by a folder sync, which today's is not, and a
   committed WAL transaction survives power loss.
3. **Grain.** A save writes the named rows. A change made in place on a thread no save names waits for the next compare
   pass (about 60 s) instead of about 1 s. Permission fields never take that path (section 3).
4. **Two files.** The rows-then-JSON order means a crash can leave a bot record *behind* the rows, never ahead.
   - A deleted owner is held deleted by its tombstone.
   - A pointer to a thread with no row is handled by the startup repair.
   - A record-only change that a crash cut off was never acknowledged.
   - A failed rename is undone by the compensating commit before the save throws; if that commit fails too, the
     committed `undo` record is applied at the next flush or the next start.
5. **Checkpoints.** Automatic checkpoints are off. A `PASSIVE` checkpoint runs on an idle timer and is forced when the
   WAL reaches 16 MB, so no save pays for one. The gate counts them.
6. **Damage and stale copies.** A missing or damaged database stops the server only when the folder's own evidence
   says the files have no complete copy of the threads. An unknown file hash alone never stops it. A database older
   than `registry.generation` is such evidence, so row-only changes are covered too. Every stop comes with a recovery
   choice, as buttons on the desktop (4 (c2)).

7. **The stage (b) soak does not prove the flipped order.** Stage (b) writes the file first and the rows a turn later,
   and never throws. A flipped folder commits rows inside the save and throws. The flipped registry is proved by the
   differential harness, the crash tests and the test-Cloud run of gate 3, and by nothing in production before the
   first wave.
8. **Waits.** Once flipped, `busy_timeout` is at most 250 ms, no other process takes a write lock, and the daily copy
   runs in a child process. Each of these would otherwise block a synchronous save, and with it the whole server.

## 9. What this unlocks next

These are follow-up stages, not designed here.

| Follow-up | What | Size |
|---|---|---|
| Paged thread lists | No longer a follow-up: built alongside the flip (decision 6, section 13). The server pages from memory first; the index of section 2 becomes the source when threads stop living in memory. | L (server M, clients L) |
| Lookups by SQL | `taskByThread` and `botByThread` go through the primary key, and `noteThreadActivity` stops scanning. | M |
| Lazy threads | Only recent and busy threads stay in memory; readers of `.tasks` go through `Store` calls, about 85 files in slices. | L |
| Routine runs as a table | `routines.json` keeps the routines; the runs become rows. Needs its own format step. | M–L |
| Webhook attempts as a table | Deliveries and attempts become rows. | M |
| Bot and room records in `registry.db` | Ends the two-file commit. | L |

## 10. What still grows with thread count after (d)

The flip makes the write cost of a thread change flat. Everything below still grows with the number of threads and
stays until section 9:

| What | Where | Cost at 11k threads (audit or estimate) |
|---|---|---|
| Start-up load of every row | `RowRegistry.loadBots()` | about the 20 ms parse of today's file, plus the query |
| Start-up repair loops | `server/store.ts:469-541`: model copies, `resumeCursors`, unread, `repairThreadUpdatedAts`, duplicate pair sweep | today's start cost, unchanged |
| `GET /api/bots` and the bot frames | `wireBot`, `server/index.ts` | 5.8 MB, 16 ms per list |
| `noteThreadActivity` on every message | scans every owner's tasks (`server/store.ts:546-552`) | about 50 µs per message |
| Whole passes | the `current = false` saves in section 3 and `patchBot({ tasks })` | one serialization and diff of that bot's threads (about 24 ms); bytes stay at the changed rows |
| The whole compare | a pass every 60 s once flipped | about 150 ms of CPU a minute (0.25 %) in 5 ms slices |
| The evidence check at start | one scan of transcript thread ids (`messages_thread`) | about 33 ms at 200,000 messages |
| Backup materialization | under the maintenance freeze | one serialization of every thread per backup |
| Heap | memory keeps every thread | 14.5 MB |
| Deletes with a busy bot | `deleteTasks`: `refreshBotActivity` and the unread scan | O(threads of the bot) CPU, no I/O |
| The `undo` of a whole-pass record save | `setAllThreadApprovalMode`, `patchBot({ tasks })` | the previous text of every row, about 10 MB inside one commit; to be measured in the bench |
| The flip itself | once per folder | an estimated 100 to 200 ms, synchronous, while idle; recorded in the history file |

## 11. Risks and how each is tested

| Risk | Test |
|---|---|
| Rows drift from memory | `OMB_THREAD_ROWS_CHECK=1` everywhere from (b): rows equal the whole serialization, and the naming check passes. The production verifier counts passes and mismatches. |
| The row layout behaves differently from the JSON | **Differential harness** (`server/registry-rows.diff.test.ts`): a seeded random generator drives two `Store`s, one JSON and one rows (unflipped, and flipped), in two data folders through the same sequence. Operations: create, fork, patch (each field class), switch, delete one or many, the bookkeeping calls, `switchTaskModel`, `setAllThreadApprovalMode`, `patchBot({ tasks })`, bot create and delete, the room thread calls, `batchSaves` wrappers, `flushLaterSaves`, injected save failures (memory must match), injected row failures (unflipped: no throw, then a later convergence), and restarts. After each step the persisted bots and rooms must be equal; after a restart the loaded registries must be equal. CI runs 200 sequences of 500 steps; a nightly run does 10,000. Failures print the seed. |
| Crash between two files | A child process killed at injected points: after the rows commit, between a record commit and its rename, after a rename, before the folder sync, inside the backfill, after each of the six flip steps, and between the flip's two renames. The restarted state must equal some state at a save point, a deleted bot must stay deleted, and the active thread must exist. Every row of the crash table in 4 (d) is a test. |
| A failed JSON write after a record change | An injected rename failure after the record commit: the compensating commit restores the rows and the save throws, then memory equals memory before the call. A second injected failure (of the compensating commit) leaves dirty rows that the next flush writes, and a restart before that flush applies the committed `undo`: after the restart, memory and disk equal the state before the call. Repeated failures raise `jsonWriteFailures`. Covers bot deletion (the bot is back after the restart), a revoked bot-level permission and a pointer change. |
| Stale files and stale databases in a flipped folder | <ul><li>An older `bots.json` whose hash is in the history loads with the rows winning.</li><li>An unknown hash, a doctor temp file or `bots.before-rows.json` put back: the rows win and the file is kept as a copy.</li><li>An older `registry.db` (copied from `registry-backups/`, or missing its WAL) with a newer task-less `bots.json`: stops on evidence 1 or 2, and otherwise starts with `unacceptedFiles` and `transcriptsWithoutRows` alerts.</li><li>An older `registry.db` after row-only commits, with `bots.json` unchanged: a revoked thread permission, then the older copy put back (and, separately, its WAL deleted): stops on evidence 3; a missing, torn or foreign `registry.generation` is not a stop.</li><li>A direct-message room, and an active thread deleted by a save whose rename was undone: no stop.</li><li>A marker brought back to 2: written as 3 again, threads intact.</li><li>An older `bots.json` with a newer database: the leftover owners' rows are kept, never deleted.</li><li>A missing or damaged database stops unless every record is inline without `threadsIn`.</li><li>A row error escapes the constructor.</li></ul> |
| Desktop recovery | A desktop fixture run of each stop reason. `registry-stop.json` is written, the boot-failure page shows the buttons, and each button restarts once with `OMB_REGISTRY_RECOVERY` and reaches a running server, with what it replaced moved aside. |
| Unnamed changes and permissions | The trace-mode naming check (CI) names the line that made the change. The source-scan test for permission fields. A production-mode test: a permission field changed in place on a thread with no save is repaired within one compare pass and raises `permissionRepairs`. |
| Rollback ladder | `scripts/verify-thread-rows-ladder.ts`: one folder of 10,000 synthetic threads, started in turn by the built servers of each release, up and down the section 7 table, including an unflipped (d) going back to 0.1.195. Run by hand at each stage's release. |
| No performance gain, or a regression | **Bench gate:** `scripts/bench-registry.ts` gains `--layout json\|dual\|rows`, the cell `1x11168`, the audit's operations, at least 200 samples per cell, bytes per operation (wrapped `node:fs` plus WAL growth), syncs per operation (checkpoint syncs counted apart, with the idle checkpoint timer running), and CPU per operation (`process.cpuUsage`, including the folded identity hash). `--gate` checks the counts and CPU against section 1 (ratios against the 100-thread cell on the same host), never 2 ms of wall time. It runs at release preparation and nightly, not on each PR. |
| Real data shape differs | **Test-Cloud proof:** a test Cloud given a synthetic 10,000-thread folder from the bench's seeding (never a customer's data). Run it through (b), (c1), (c2) and the flip. Check the counts, load time, the stall histogram (`server/perf/loop-stalls.ts`), a rollback to the reader, a workspace backup and restore, and an Admin restore point. |
| Backups lose or leak threads | `server/workspace-backup.test.ts` and `scripts/verify-workspace-backup.ts`: a 0.1.195 archive holding a raw `registry.db` restores. A backup from a flipped folder restores into 0.1.195 with every thread. The team-private filter drops private threads, and the before-rows files, the unaccepted and damaged copies and `registry.generation` are absent. Restore drops `registry.db*` and moves the set-aside copies into the safety copy. A Cloud stage taken between a record commit and its rename restores to the state before that save. The Cloud stage snapshots `registry.db`. |
| Windows | The Windows CI job runs the row tests and the harness, with a second handle holding the WAL during writes. It runs the flip with a second handle on each of the database, its log, `bots.json` and `registry.generation`. |
| An older release starts on a flipped folder | The built 0.1.198 server is started on a flipped test folder with its marker removed. The database must be byte-for-byte untouched. The current release then starts: rows win, the rewritten file is kept as a copy, a thread made on the old release is imported, the marker is 3 again. |
| A switch empties a flipped folder | A flipped folder is started with `OMB_THREAD_ROWS=off`, with a flag listing the version, and with `"*"`; a running server gets a refreshed flag that says off. Every thread is there each time. |
| A path discards rows that are the truth | Each of the six stage (b) paths is driven on a flipped folder (a damaged file, a changed inode, a missing `backfill` row, an owner missing from the file and from memory): `mayDiscardRows` says no and nothing is deleted. A source scan of the flipped class. |
| A flip step fails without a crash | A full disk and a blocked rename injected at each of the six steps, with the process left running: the state is the one the table in 4 (d) names, saves keep working, and the flip finishes or is undone as stated. |
| Gate numbers lost at a restart | A server restarted nightly for a simulated week shows its passes per day and its load-compare results in the health report. A deleted `registry.db` does not clear `flip_blocked`. |
| A flip nobody allowed | A folder that meets every condition does not flip on a bundled or cached flag, on a flag older than an hour, with `percent: 0`, or on a network or synced folder. |
| A purge removes a conversation that came back | A deleted thread is restored (a workspace restore, a merge from another server, a team import under the same id) while its purge is half done: no further message is removed (section 13). |
| Stale rows let the engine-session sweep drop sessions (`server/host/engine-session-sweep.ts:4-8`) | The sweep reads the in-memory registry. In an unflipped folder rows never replace the JSON (load-compare only), so the sweep never sees stale rows. In a flipped folder rows are the truth, and the hash history and the evidence checks (4 (c2)) keep an older database from loading silently. The ladder and stale-file tests assert that the sweep's input equals the JSON-store run. |

## 12. PR by PR

| # | Release | PR | Size | Review must check |
|---|---|---|---|---|
| 1 | 0.1.196 | The seam: the `RegistryStore` calls, the `Store` sites (including `deleteThreads` on the narrowed path and the thread a delete builds), `setTaskActivity` kept whole, the `cloud-chat-merge.ts:250` naming, `readRegistryFolder`, the test-mode naming check, the fault matrix, the bench extension | M | byte identity; failure injection; no reader changed |
| 2 | 0.1.198 | Per-task `BotsText` (held from (a)), serializing only the threads a save names | M | byte identity under `assertNarrowed`; serialization CPU no worse than (a) |
| 3 | 0.1.196 | Backup validator drops `registry.db*` entries | S | a 0.1.195-made archive with one restores |
| 4 | 0.1.196 | A1 labels and A2 `dataFormat` | S | names exactly as the Admin design |
| 5 | 0.1.198 | `registry-db.ts` and `registry-rows.ts`: schema (with `tombstones`), automatic checkpoints off plus the idle checkpoint timer, diff and flush, backfill, folded identity hash, failure handling, verifier | L | Row failures never throw while unflipped. The backfill marker is in its transaction. Slices by rows. Counts only. The hash is folded, never a whole-file hash per save. |
| 6 | 0.1.198 | `DualRegistry` wiring, `OMB_THREAD_ROWS_CHECK` (both checks, and trace mode), the permission-field source scan, switch, remote flag | M | The whole suite is green with checks on. Trace mode names the line that made a change. The flag can only lower. |
| 7 | 0.1.198 (materialized backups and the matched JSON pair were not built; they are PR 12) | Files and lists: `EXCLUDED` (with `registry.generation` and the unaccepted and damaged copies), the restore drop of `registry.db*`, the restore move of old copies to the safety copy, `CLOUD_STAGE_DATABASES` with the matched JSON pair, `SECRET_FILES`, sentinel, doctor, headless, `close()`, env test, materialized backups | M | No backup carries the database or the before-rows files. A restore drops the database and moves the old copies. The Cloud stage pair's hashes match the staged history. |
| 8 | 0.1.198 | Bench extension and gate, differential harness | M | Seeds reproduce. The gate reads counts and CPU, with checkpoints counted apart. |
| 9 | (c1) | A3 and A4: the step rule against the last published release | S–M | Refuses a bump past an unpublished reader. |
| 10 | (c1) | Load-compare with three results, against the text as read; `registry-history.json`; health fields; `flip_blocked` moved out of the database | M | A torn database with a matching identity is "wrong". A rebuild never makes a start "clean". The numbers survive a restart and a deleted database. |
| 11 | (c1) | Schema version 2 (untyped virtual columns, `threads_list` and the two other indexes); `mayDiscardRows` on all six paths; the folder's state read before any switch | M | 0.1.198 leaves a version-2 file alone. A record with text or a fraction in a time field still commits. Write cost within the bench gate. |
| 12 | (c1) | Materialized `readRegistryFolder` and workspace backups (not built in (b)); the Cloud stage's matched set, which fails loudly for a flipped folder | M | A flipped test folder's backup restores into 0.1.195 with every thread. A team backup of it holds no private thread. |
| 13 | (c1) | Section 13, in parts. **13a (built):** `listedThreads`, derived settling and the cursor as pure rules, and the `thread_purges` table. **Still to build, each its own PR:** `closedAt` on bot threads; a delete that cancels, closes approvals and cascades; the purge job; creation keys for runs | M | 13a changes no behaviour. Later: the purge re-checks before every statement. A thread that comes back stops its purge. Nothing deletes a conversation without a person's command. |
| 14 | (c2) | The flipped registry as its own class: the per-file rules; rows with `deletedAt` not loaded; opening without create or delete; the hash history; the evidence checks; the one write order with `undo` per file; orphan owners kept; `RegistryLoadError`; `reads: 3`; `readRegistryFolder` on rows; the stop record and the two exit codes; the recovery choices as doctor choices under the lease; the deleted row written and the copied fields dropped (both moved here from PR 17, since the reader writes as the flip does); the idle checkpoint timer | L | Every row of the crash table is a test. No discard path is reachable. The three switches do nothing on a flipped folder. The ladder runs. |
| 15 | (c2) | Desktop recovery: the buttons on the boot-failure page (`electron/error-pages.mjs`, `electron/registry-recovery.mjs`), and `OMB_REGISTRY_RECOVERY=<choice>:<stop id>` applied once before the database opens | M | Each stop reason reaches a running server from the buttons. Nothing is deleted. |
| 16 | (c2) | Tests and scripts behind `server/testing/registry.ts` | M | No test reads `bots.json` for threads directly. |
| 17 | (d) | The flip: its conditions, the six steps as one synchronous block, a step that fails, resuming, the flag's allowance, `user_version` 3, `threadsIn`, the per-folder marker, copied fields dropped, the 60 s compare, the deleted row written, the daily copy in a child process, `writes: 3` | L | Gates 2 and 3 are met first. Injection at each step, crash and no crash. An unflipped folder stays at marker 2 and version 2. |
| 18 | alongside | Paged lists (section 13): the routes, the `thread.deleted` frame, the client sites that infer deletion from absence, search and unread on the server | L (server M, clients L) | A client that does not opt in sees no change. A paging client never treats a missing thread as deleted. |

## 13. Conversation states and lists

These rules come from the owner. They replace any plan to delete conversations automatically.

### Rules

1. **Nothing deletes a conversation automatically.** Not by age, not by count, not for an automation's runs. Two
   earlier attempts to clean up run conversations were parked, because reviews kept finding paths that deleted the
   wrong ones. This is out of scope for good. The server's removals of an empty thread it made in the same operation
   (an unused results thread, a handoff that failed to start, a duplicate handoff thread, a half-written fork) are the
   only exceptions, and each requires that the thread has no messages.
2. **A conversation is in one of four states.**

   | State | Field in `record` | Set by | Reversible | In the main list |
   |---|---|---|---|---|
   | open | none | — | — | yes |
   | settled | `closedAt` (with `closedBy`), or derived: idle for 7 days | a bot, a person, or time | yes: any new activity | no; listed under "Ended", the newest 25 sent first |
   | archived | `archivedAt` | a person, the CLI, a finished one-shot hand-off | yes | no; history kept; new messages refused |
   | deleted | `deletedAt` (after the flip) | a person's command | no | no; the content is removed in the background |

3. **Settled is the closed state the app already has**, not a new one. Today a bot can close a bot thread
   (`closedBy`, cleared when a turn starts), a person or a bot can close a room thread (`closedAt` and `closedBy`,
   cleared by a new line), the list shows them under "Ended", and the inbox computes "Finished" in the client. Bot
   threads gain `closedAt` and may be closed by a person, as room threads can. The inbox reads the same rule.
4. **Settling by time is derived, not stored** (decision 4). A thread counts as settled when `closedAt` is set, or
   when its `order_at` is more than seven days old and no guard holds. No job writes it. So nothing durable can be
   wrong, a first run does not write thousands of rows, and new activity undoes it. The guards:
   - pinned;
   - running;
   - waiting on an approval or an answer;
   - a check-back, a wait or handed-off work armed for it;
   - opted out. This is `pinned` until the owner wants a separate switch, which would be one boolean in `record`.
5. **"Being viewed on another device" guards nothing.** Presence keeps engines warm and routes notices. It never
   blocks a settle, an archive or a delete.
6. **Archive is separate and reversible:** hidden from lists, history kept, new messages refused (owner question 7).

### One list rule

`listedThreads(tasks, now, guards)` in the protocol package (`packages/phone-protocol/src/thread-list.ts`) is the
only definition of the lists and their order. The server, the clients and the SQL query of section 2 are to follow it.

- **State and list are two things.** Every conversation is in exactly one of `open`, `settled`, `archived` and `runs`
  (an automation's run conversations, whatever their state), so the four together are everything. `main` is the part
  of `open` that today's main list shows: it leaves out a conversation a bot opened and a snoozed one, as
  `nextOpenThread` always has. Those two kinds are still open, and a paged list of open conversations carries them.
- **Pinned is always open**, even when a bot or a person closed it. Pinning is the opt-out from settling.
- **A guard keeps an idle conversation open.** It does not reopen one that was closed.
- **A record with no time at all is never settled by time.** Its age is unknown. It sorts last.
- **`now` is the server's clock.** A client that works the rule out with its own clock can disagree with another
  device near the seven-day line, so a paging client takes the lists the server gives.
- **Order:** pinned first, then `lastThreadOrderAt ?? createdAt` newest first, then thread id ascending. A list a
  client holds whole is still drawn by `orderedThreadList`, which breaks a tie by list position; the two differ only
  between conversations with the same time.

What is wired: `nextOpenThread`, `orderedThreadList` and `isSnoozed` live in that module and behave as before.
Settling by time, `listedThreads` and the cursor are read by nothing until a paged list uses them, and the load-compare
does not check the SQL answer against them yet.

### The cursor

A paged list continues from `before=<pinned>,<order_at>,<thread id>`: the last conversation of the page before, as
`1` or `0` for pinned, its `lastThreadOrderAt ?? createdAt` (0 when it has neither), and its id. The next page is every
conversation that sorts strictly after it. It names a conversation, never a position, so it means the same from memory
and from rows, and a conversation made or deleted between two pages neither repeats nor hides another. A conversation
that moves between two pages (new activity, a pin) is on the page its new place belongs to; a client hears of that
move on the event stream.

### Delete

A delete is a person's command. It marks the conversation deleted at once and removes the content later.

- It cancels a running turn and closes open approvals for the thread, instead of refusing. (Today a delete of a
  running thread is refused, and open approval cards are not closed.)
- It cascades to the conversations the thread opened (`openedBy.threadId`) and to its side conversations. A fork is
  its own conversation and is not included.
- One deletion is planned at a time. There is no undo.

**Before the flip** the thread leaves `bots.json` at once, as today. That is the mark, and every release reads it
correctly. A tombstone cannot be used yet: a row that memory lacks is repaired away by the verifier, any rebuild from
the JSON drops it, and a tombstone inside the JSON would show as a live thread on a rollback release.

**After the flip** the row stays and `record` gains `deletedAt`, in the commit the person's command returns from. The
list index skips it. The reader release reads the field and, on a flipped folder, writes it too (it writes exactly as
the flip release does, decision 2): without the row, an older `bots.json` that names a deleted active thread would
stop the next start as evidence 1.

**In both periods the content goes in the background.** Today a delete removes the whole transcript in one
transaction, up to 500 threads at once, with search triggers on every message row. That is a stall on a large
selection.

- `messages.db` gets a table `thread_purges(thread_id PRIMARY KEY, requested_at, attempts)`. The row is written
  before the registry change, in the same file as the content, so a restore of that file carries its own queue.
- A job removes a few hundred message rows per turn of the event loop, then the thread's files.
- **Before every statement it checks that the thread is still deleted.** Before the flip: no thread with that id is
  in the registry. After it: `deleted_at` is set. The server is one process and the database calls are synchronous,
  so the check and the statement cannot be separated.
- If the thread is back (a restore, a merge from another server, a registry write that failed), the queue row is
  dropped and nothing more is removed.
- **Every path that imports a transcript clears the queue row for that thread id first.** The team import writes the
  transcript before it adds the thread, and a check that reads "absent" must not remove what was just imported.
- The job is safe to run twice and resumes after a restart. An older release ignores the table; the transcripts wait,
  unreachable, until a current release runs again.

**What exists today.** Only the table, made when `messages.db` is opened (`server/thread-purges.ts`). Nothing writes a
row and no job runs: a delete still removes the whole transcript in its own transaction, a running conversation is
still refused, and nothing cascades. A team backup's copy of `messages.db` drops the rows that name a member's private
conversation, as it drops that conversation's other rows.

**The purge job's contract**, for whoever builds it. A first version was reviewed and taken out; these are the rules it
broke or left open.

- **A lock is not a failure.** Another connection can hold the write lock ("database is locked"). The step is tried
  again later with a growing wait; the queue never stops for it.
- **One bad row must not block the rest.** `attempts` is read: after a few failures a row goes to the back of the
  queue, and it is reported, never dropped silently.
- **Files go before the queue row.** A conversation's files (the transcript's side files, attachments nothing else
  uses) are removed while its row is still queued, and the row is dropped last, so a crash in between resumes instead
  of leaving files nothing will ever remove.
- **The attachment-name index is told** (`attachmentNameIndex.threadsDeleted`), as `deleteThreads` tells it today.
- **One transaction per step**, counting `attempts` inside it.
- **Every import path clears the queue row first**, in the import's own transaction: `importThread`, and any other
  writer that can bring a conversation back, unless the check below reads the registry at that moment.
- **The check before every statement** is the one above, and a row whose conversation is back is dropped untouched.
- **Tests run on the real schema**, opened by `message-db.ts`, and cover a lock held by a second connection, a crash
  between any two statements, a restore after a delete, and an older release opening the file.

**The cascade is not built.** A delete removes the conversation the person named and nothing else
(`server/delete-leaves-children.e2e.test.ts` holds this). Before one is built the owner decides, for a conversation
that would be removed only because its opener was: a pinned one; a running one; one that is private to another person
on a Team Cloud; a standing work conversation (`@X · work`) a person later wrote in; and whether a person leaving a
team removes work on teammates' bots. Until then each child must pass every check a direct delete of it would.

When the content is gone, the flipped record is cut down to `{ threadId, deletedAt, purgedAt }`. The title goes last.
The row is kept for good: a few dozen bytes that let every reader tell "deleted" from "not loaded". The merge from
another server reads it, instead of inferring a deletion from "sent before, absent now, no messages" as it does today.

### Lists and paging

Paged lists are built alongside the flip (decision 6). The server holds every thread in memory through (d), so it can
serve a partial list from memory now. The index of section 2 becomes the source only when threads stop living in
memory.

- **Server.**
  - `GET /api/bots?threads=page` sends, per bot: every open thread, every pinned thread, the newest 25 settled, and a
    count of the rest.
  - `GET /api/bots/:id/threads?before=<pinned>,<order_at>,<thread id>&state=open|settled|archived` pages the rest
    ("The cursor", above).
  - `GET /api/bots/:id/threads/:tid` fetches one by id.
  - Title search, unread totals and older automation runs get server routes, since a client no longer holds
    everything.
  - A client that does not ask gets the full list, as today. The event stream already has this kind of opt-in
    (`?frames=thread`).
- **Frames.** A `thread.deleted` frame is added; today a delete sends a whole bot frame and the client works out what
  is gone. A bot frame for a paging client carries only the changed thread.
- **A missing thread never means deleted.** A paging client removes a thread only on a `thread.deleted` frame, or on a
  "deleted" answer from the fetch-by-id route. These sites infer deletion from absence today, and change first:
  - `src/state/store.tsx` (the open conversation's messages are dropped when its thread is not in the new list);
  - `src/lib/thread-stamps.ts` (`mergeTaskStamps` keeps only incoming threads);
  - `src/state/thread-navigation.ts` ("That thread is no longer here");
  - `src/components/ThreadRefs.tsx` and `use-thread-prefetch.ts`.
- **What the server part does today** (`server/thread-paging.ts`, `server/routes/thread-pages.ts`,
  `server/host/thread-pages-host.ts`). The app uses the smaller step below and the fetch by id; nothing pages its
  lists yet.
  - **One view.** Every route cuts its answer from the bot exactly as that viewer's snapshot carries it (the wired bot,
    narrowed to the viewer), so a list, a search, the unread total and a fetch by id agree with the snapshot about
    which conversations exist, their titles and their unread marks. The cost is that a bot's conversations are all
    wired before a page is cut: about 14 ms a call for a bot with 10,000 conversations, of which 13 ms is the wiring.
  - **Who.** The list, search and unread routes are an owner's or an admin's only; a member and a phone are refused
    until those routes are opened to them on purpose. The fetch by id is open to a member too, who gets what their own
    snapshot shows and 404 for anything else. `GET /api/bots?threads=page` and `?runs=active` are the snapshot route, so
    whoever reads the snapshot may ask for them.
  - **The first page** carries every open conversation, the newest 25 settled, and, whatever its state or age: a
    pinned one, a running one, one waiting on a person or on teammates, one with a check-back or a wait armed, an
    unread one, the bot's selected conversation and its main chat. `threadCounts` gives the size of each list and how
    many settled ones were left out.
  - **`total`** on a page is the size of the whole list for that viewer at that moment, the state and the search
    applied and the cursor not. It can differ between two pages.
  - **Search** matches the title as the viewer sees it, ignoring case, in all three lists at once unless a state is
    given. It never reads message text.
  - **An automation's run conversations are in no list**, searched or not, as they are in none of today's. They are
    counted (`threadCounts.runs`), the first page still carries one that is running or selected, and any one can be
    fetched by id. The route for older runs is not built.
  - **`thread.deleted`** is sent from the store's own change, so every way a bot's conversation is removed sends it:
    one frame per bot for what one delete removed. It goes only to a stream opened with `/api/events?threads=page` or `?runs=active`, and of those only to a viewer who
    could read the conversation, and ahead of the bot's own frame; a conversation made ahead and never used is told to nobody. A room's conversations and a deleted
    bot's are not sent (the room's frame and `bot.deleted` say it). A bot frame is still whole for a stream that only pages.
  - **Deleted or unknown.** The fetch by id answers 410 for a conversation this run of the server saw deleted, to a
    viewer who could have read it; anything else missing is 404. Until a folder keeps deleted rows there is no durable
    record (the `tombstones` table of section 2 exists, and nothing writes it before the flip), so after a restart a deleted conversation is 404 like one that never was. A paging client therefore
    removes a conversation on the frame or on a 410, and treats 404 as "not known", never as deleted.
- **The step before full paging: no finished automation runs** (`?runs=active` on `GET /api/bots` and `/api/events`).
  Almost every list in the app skips an automation's run conversations, and one bot can have thousands of them.
  - **What is sent.** Every conversation that is not a run's, and the runs that are running, waiting on a person or on
    teammates, armed, pinned or unread, with the bot's selected conversation and its main chat. A run nobody opened is
    not unread: the store keeps a run's own mark clear, and on a Team Cloud a person has one only when a reply came
    after they read it. The event stream cuts a whole bot frame the same way, for that viewer; a frame of one changed
    thread is never cut.
  - **`threadCounts` marks a list that lacks something.** It comes only with such a list. Without it the list is whole,
    so a client drops what it lacks: that is every older server, which ignores the question, and every answer that
    still carries the bot whole (a switch, a new conversation).
  - **The app** (`src/state/left-out-runs.ts`) keeps a run it knows when a marked list lacks it, now finished, and drops
    it on `thread.deleted`. What names a run that is not held (its automation, the line it posted, a link, a notice)
    asks for it by id; opening one asks the server for it, and a 404 or 410 says it is gone. An action on every
    conversation of a bot reads the bot whole first. A list that is read again after a gap keeps only the run the chat
    stays on. That one is asked for again whenever a list lacks it, because its bot may have changed or it may be gone;
    when it is, the chat moves to the one the server has open.
  - With `threads=page` as well, the snapshot is the page.
- **Frames with only what a change touched** (`/api/events?frames=thread&changes=any`). With `frames=thread` alone, a
  change of one conversation comes as the bot with that conversation alone (`tasksPartial`) and any other as the whole
  bot, which is over a megabyte for one with thousands of conversations. With `changes=any` too, a frame carries the
  conversations the change touched, new ones first, or none when only the bot itself changed. It is still whole when one
  is gone or any may have changed.
  - **`asOf`.** Whole bots repair a client that lets an older answer overwrite a newer frame, so only a client that
    compares the two may ask. Every answer with a bot says how far the live events were when it was read, and every
    `bot`, `bot.deleted` and `thread.deleted` frame says where it stands. The app does this in `src/state/older-copies.ts`.
  - **Who.** With `frames=thread` alone, only a viewer who sees every conversation; everyone else gets whole bots, cut
    to what they may read. With `changes=any`, everyone else's copy is worked out from the whole bot the same way, and
    goes without the conversations that stream was already sent (`server/host/sent-rows.ts`). It is whole for the first
    frame of a bot on a stream, for every replayed one, and when a conversation goes or moves.
  - **Coming back.** For a bot with more than 200 conversations, the whole form of such a change is made only while a
    stream is open that gets it and for five minutes after one closed. A stream that missed one that was not made is told
    `resumed: false`.
- **Size.** About 100 files under `src/` read a bot's threads. Most render what they are given and keep working on a
  partial list. Server M, clients L. It does not depend on the flip.

### Automations

- A run's conversation is created with a `creationKey` derived from its trigger: the automation and the scheduled
  time, or the endpoint and the delivery id (a hash of the body when the sender gives none). The create looks the key
  up first, so a retry returns the same conversation. Today run ids are random, and a delivery without an id makes a
  second run and thread on a retry.
- One run of an automation is in flight at a time; the next waits. Today this holds for scheduled runs and not for
  manual ones.
- The last 50 deliveries per automation are kept as history (owner question 8). This also shrinks two files that are
  written whole today. It is separate work.
- Conversations made by runs are settled by the same seven-day rule and are never cleaned up. Evicting a run from
  history never touches its conversation.

### When

| Now, no flip needed (PR 13) | With (c1) | Needs the flip | Alongside or separate |
|---|---|---|---|
| rules 1 and 5 written down; derived settling on the server; `closedAt` on bot threads; a delete that cancels, closes approvals and cascades; the purge queue; creation keys; one run in flight | the shared list rule; the virtual columns and `threads_list`; the list query checked by load-compare | the deleted row that stays; the scrubbed title; the merge reading it | paged routes and clients (PR 18); archive refusing new messages; fifty deliveries |

## 14. Release plan, gates and stop conditions

Releases are a day or two apart, so gates are in days and counts. The thresholds are per reporting Cloud unless a line
says fleet. Desktops send no telemetry; their gate is the per-folder rule in 4 (d). The thresholds were proposed by
the third review and stand until the first numbers argue otherwise.

| Step | Contents | Format | Kill switch |
|---|---|---|---|
| (b), 0.1.198 | as shipped | 2/2 | `OMB_THREAD_ROWS=off`; the flag's `rowsOff` |
| (c1), next | 4 (c1) | 2/2 | the same; a rollback to 0.1.198 turns rows off there |
| (c2), after gate 1 | 4 (c2) | 2/3 | the same, for unflipped folders; it flips none |
| soak | fixes only | 2/3 | the same |
| (d), after gates 2 and 3 | the flip, allowance 0 in the bundled flag | 3/3 | the flag's `flip.hold`, `flip.percent` and `flip.installs`; the Admin's rollback to the reader release. Nothing un-flips a folder. |

**Gate 1, before (c2) is published** (numbers from (b) and (c1)):

- at least 700 Clouds on (c1) or later for 7 days, and every test install;
- per Cloud: backfill done, and at least 3 full verifier passes on each of 5 days;
- fleet: load-compare "wrong" is 0. Any "wrong" is traced to a fixed bug, and the 7 days start again;
- no "behind" after a clean stop;
- no row write failure that is not a full disk;
- longest slice: p99 at or below 10 ms, none above 50 ms; the stall histogram no worse than before (b);
- the number of Clouds with duplicate thread ids is known (owner question 6);
- a workspace backup of a 10,000-thread test folder restores into 0.1.195 with every thread.

**Gate 2, before (d) is published:** items 1 to 12 of "Before (d) is published" in section 7.

**Gate 3, before any real folder flips:**

- the reader release has been the stable release for 7 days, with gate 1's numbers still holding;
- on test Clouds with 10,000 synthetic threads: the flip; a kill at every step, and a failure without a kill at every
  step; a rollback to the reader release with a day of scripted traffic, then forward again; a workspace backup and
  restore; an Admin restore point taken under traffic and restored; every recovery choice reaching a running server;
- the bench gate passes for the flipped layout.

**Waves**, set by the flag's allowance:

1. test Clouds and the team's own installs: 3 days;
2. 1 % of Clouds: 3 days;
3. 10 %: 4 days;
4. 50 %: 3 days;
5. all Clouds: 3 days;
6. self-hosted and desktop, per folder (decision 5).

A wave moves on only if, for every flipped folder that reports:

- none has stopped with a recovery choice;
- every flip's thread counts match, before and after;
- `repaired`, `permissionRepairs`, `jsonWriteFailures`, `unacceptedFiles`, `orphanOwners` and
  `transcriptsWithoutRows` have not risen;
- save time p95 is no worse than on unflipped folders.

**Stop the rollout** (the allowance to 0 and `hold` to true) on any one of:

- a flipped folder stops with a recovery choice for a reason nobody staged;
- a thread count differs across a flip;
- `repaired` is above 0 on a flipped folder without a named bug;
- a report of a missing conversation from a flipped install;
- a loop stall above 250 ms caused by the flip or the compare;
- a rollback to the reader release does not come up on a flipped folder.

Stopping holds new flips. It does not un-flip. A flipped folder that is wrong is repaired from its daily copy, its
before-rows copy, or the Admin's restore with data.

## Questions for the owner

1. **Database file.** A new `registry.db` (recommended), or `messages.db`? `messages.db` would make a thread deletion
   one transaction with its transcript, but it shares a `NORMAL` connection with every message write.
2. **Rooms in the same format step.** Recommended: yes. One two-release step and one Admin acknowledgement instead of
   two.
3. **The desktop recovery buttons.** When a flipped folder stops on evidence that its rows are older, should the
   desktop offer "Keep the threads as they are" as a button, beside "Restore the newest saved copy"? Keeping them
   loses threads newer than the rows, and the file is kept as a copy. Recommended: offer both, with the loss stated on
   the button. A desktop has no doctor and no command line, so without a second button the person's only way out is a
   copy that may be older still. (The switch question is settled: the owner's working answer is the remote flag for
   every install, with the per-Cloud Admin plumbing waived.)
4. **Pace of (d).** Decided on 2026-12-06 (decisions 1, 3 and 5): the stage is split, flips follow the gates of
   section 14 and the flag's allowance, and desktops flip last.
5. **Unnamed in-place changes once flipped.** Recommended: a whole compare pass every 60 s writes them, instead of
   keeping today's whole serialization within 1 s, which costs about 24 ms per busy second at 11k threads and would
   cancel most of the CPU gain. The compare costs about 0.25 % of CPU. Permission fields never take this path. The
   naming check in (b), in trace mode, points at each case so it gets named before any folder flips. A case that
   remains is lost in a crash only inside one 60-second window.
6. **Open: duplicate thread ids.** A folder with one duplicate never flips. If the (c1) numbers show any Cloud with
   duplicates, an automatic repair must be designed before (d).
7. **Open: archive and new messages.** Section 13 says an archived conversation refuses new messages. Today one kind
   (a finished hand-off) is reopened by a new line instead. Recommended: keep that one exception and refuse the rest.
8. **Open: how many deliveries to keep.** Section 13 keeps the last 50 per automation; today the caps are 2,000.
   Recommended: 50, as separate work.
