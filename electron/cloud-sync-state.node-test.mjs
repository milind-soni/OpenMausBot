import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSyncState } from "./cloud-sync-state.mjs";
import { commitCount } from "./fixtures/cloud-sync-state-file.mjs";

test("keeps the base, PC places, failures and flags across a reopen, and forgets them on reset", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omb-sync-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "cloud-sync", "state.db");
  let state = openSyncState(file);
  state.setBase("f1", "a.txt", { sha256: "s", size: 3, mtimeMs: 1.5 });
  state.setPlace("bot-b-t", "/Users/ash/Documents/MausBot/Owl/Plan");
  assert.equal(state.failed("f1", "x.xlsx", "EBUSY"), 1);
  assert.equal(state.failed("f1", "x.xlsx", "EBUSY"), 2);
  assert.deepEqual(state.failures(), []);
  assert.equal(state.failed("f1", "x.xlsx", "EBUSY"), 3);
  state.setMeta("relinked:f1", "1");
  state.close();
  state = openSyncState(file);
  assert.deepEqual(state.base("f1"), new Map([["a.txt", { sha256: "s", size: 3, mtimeMs: 1.5 }]]));
  assert.equal(state.place("bot-b-t"), "/Users/ash/Documents/MausBot/Owl/Plan");
  assert.deepEqual(state.failures(), [{ folderId: "f1", path: "x.xlsx", error: "EBUSY" }]);
  state.cleared("f1", "x.xlsx");
  assert.deepEqual(state.failures(), []);
  assert.equal(state.meta("relinked:f1"), "1");
  state.dropBase("f1", "a.txt");
  assert.equal(state.base("f1").size, 0);
  state.setBase("f1", "b.txt", { sha256: "t", size: 1, mtimeMs: 2 });
  state.reset();
  assert.equal(state.base("f1").size, 0);
  assert.equal(state.place("bot-b-t"), null);
  assert.equal(state.meta("relinked:f1"), null);
  state.close();
});

function openTemporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "omb-sync-state-"));
  const file = join(dir, "state.db");
  const state = openSyncState(file);
  t.after(() => { state.close(); rmSync(dir, { recursive: true, force: true }); });
  return { file, state };
}
const row = (n, mtimeMs = n + 0.25) => ({ path: `src/file ${n}.ts`, sha256: `sha-${n}`, size: n, mtimeMs });

test("many rows recorded at once equal the same rows recorded one by one", (t) => {
  const single = openTemporary(t).state, batched = openTemporary(t).state;
  for (const state of [single, batched]) {
    for (let n = 0; n < 5; n++) state.setBase("f1", row(n).path, row(n, 1));
    state.setBase("other", row(0).path, row(0, 1));
  }
  const records = Array.from({ length: 20 }, (_, n) => row(n + 2));
  const forgets = [{ path: row(0).path }, { path: row(3).path }, { path: "never recorded.ts" }];
  for (const record of records) single.setBase("f1", record.path, record);
  for (const { path } of forgets) single.dropBase("f1", path);
  batched.recordBase("f1", records, forgets);
  assert.deepEqual(batched.base("f1"), single.base("f1"));
  assert.equal(batched.base("f1").size, 20);
  assert.deepEqual(batched.base("other"), single.base("other"));
});

test("many rows are one commit, and none are no commit", (t) => {
  const { file, state } = openTemporary(t);
  const before = commitCount(file);
  state.setBase("f1", "a.ts", row(1));
  state.setBase("f1", "b.ts", row(2));
  assert.equal(commitCount(file) - before, 2);
  state.recordBase("f1", Array.from({ length: 500 }, (_, n) => row(n)), [{ path: "a.ts" }, { path: "b.ts" }]);
  assert.equal(commitCount(file) - before, 3);
  state.recordBase("f1", []);
  state.recordBase("f1", [], []);
  assert.equal(commitCount(file) - before, 3);
});

test("an error among many rows keeps what was there, and leaves the file unlocked and usable", (t) => {
  const { file, state } = openTemporary(t);
  state.setBase("f1", row(1).path, row(1, 1));
  const kept = state.base("f1");
  assert.throws(() => state.recordBase("f1", [row(1), row(2), { ...row(3), sha256: null }, row(4)]), /NOT NULL/);
  assert.deepEqual(state.base("f1"), kept);
  const other = new DatabaseSync(file);
  other.prepare("INSERT INTO meta VALUES (?, ?)").run("other", "1");
  other.close();
  state.setBase("f1", row(5).path, row(5));
  state.recordBase("f1", [row(6)]);
  assert.deepEqual([...state.base("f1").keys()].sort(), [row(1).path, row(5).path, row(6).path]);
});
