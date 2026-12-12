import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { cleanWorkspaceDir, profileDir, profilesDir } from "./clean-workspace.mjs";
import { acquireDataDirLease, clearRecordsAnotherMachineLeftInOwnFolder } from "./data-dir-lease.mjs";
import { acquireOwnFolderLease, ownFolder } from "./own-folder-lease.mjs";

// "This computer" on the rail that never opens, at every start: its profile's folder holds a lease record another
// machine wrote (the home folder came from another computer), which the lease refuses for good.
const LEASE_NAME = "openmausbot-server.lease";
const CHILD_DIR = ".openmausbot-server-child";
/** This machine's id and another's, as the lease records them (hashed), for a test that must not depend on its runner having one. */
const HERE = "a".repeat(32), THERE = "b".repeat(32);

function computer(t) {
  const parent = mkdtempSync(path.join(tmpdir(), "omb-own-lease-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDir = path.join(parent, ".openmausbot");
  mkdirSync(dataDir, { recursive: true });
  return { parent, dataDir, profile: profileDir(dataDir, "default"), logs: [] };
}

async function exitedPid() {
  const child = spawn(process.execPath, ["--eval", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  return pid;
}

/** A record as this process writes it in `dir`. */
function ownRecord(dir) {
  const lease = acquireDataDirLease(dir);
  const record = JSON.parse(readFileSync(path.join(dir, LEASE_NAME), "utf8"));
  lease.release();
  return record;
}

/** The record another machine's server left: another machine id, another name, another boot, a pid long gone here. */
async function fromAnotherMachine(dir, machine = THERE) {
  return { ...ownRecord(dir), host: "old-mac.example.test", boot: randomUUID(), machine, pid: await exitedPid(), token: randomUUID() };
}

function plant(dir, record, name = LEASE_NAME) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return file;
}

/** As main takes a folder's lease. `alone`: what the volume check says; `machine`: this machine's id (HERE unless given).
 * With neither, the real checks. */
const take = (w, dir, alone, machine = HERE) => acquireOwnFolderLease(dir, { dataDir: w.dataDir, log: (line) => w.logs.push(line),
  ...(alone === undefined ? {} : { clear: (folder, options) => clearRecordsAnotherMachineLeftInOwnFolder(folder, { ...options, local: () => alone, machine: () => machine }) }) });

test("only the clean workspace's folder and a profile's are this computer's own: never the data folder, a named environment, or anything else nearby", (t) => {
  const { parent, dataDir } = computer(t);
  assert.equal(ownFolder(dataDir, cleanWorkspaceDir(dataDir)), true);
  assert.equal(ownFolder(dataDir, profileDir(dataDir, "default")), true);
  assert.equal(ownFolder(dataDir, `${profileDir(dataDir, "work-2")}${path.sep}`), true, "however it is spelled");
  for (const other of [dataDir, path.join(parent, "work-environment"), profilesDir(dataDir), path.join(profileDir(dataDir, "default"), "inner"), profileDir(dataDir, "Not An Id"),
    path.join(dataDir, "default"), `${cleanWorkspaceDir(dataDir)}-2`, "", null]) assert.equal(ownFolder(dataDir, other), false, String(other));
  assert.equal(ownFolder("", cleanWorkspaceDir("")), false);
});

test("a profile's folder holding a lease another machine left: the lease alone refuses it at every start; as the app takes it, it is cleared where the folder is this computer's alone", async (t) => {
  const w = computer(t);
  const stale = await fromAnotherMachine(w.profile);
  const file = plant(w.profile, stale);
  assert.throws(() => acquireDataDirLease(w.profile), /owned by a process on another machine/i, "what the person's click ran into, for good");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), stale);

  const lease = take(w, w.profile, true);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, process.pid, "the lease is this app's now");
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0], /removed .*openmausbot-server\.lease, left by another computer \(old-mac\.example\.test, process \d+\)/);
  assert.equal(lease.release(), true);
});

test("the same for the server child's own record and a recovery record another machine left, and for the clean workspace's folder", async (t) => {
  const w = computer(t), clean = cleanWorkspaceDir(w.dataDir);
  const stale = await fromAnotherMachine(w.profile);
  const child = plant(path.join(w.profile, CHILD_DIR), { ...stale, token: randomUUID() });
  const reaper = plant(w.profile, { ...stale, token: randomUUID(), targetToken: stale.token }, `${LEASE_NAME}.reap-${stale.token}`);
  plant(w.profile, stale);
  assert.throws(() => acquireDataDirLease(w.profile), /delegated server on another machine/i);
  const lease = take(w, w.profile, true);
  assert.equal(existsSync(child), false);
  assert.equal(existsSync(reaper), false);
  assert.equal(w.logs.length, 3, "each one logged");
  assert.equal(lease.release(), true);

  plant(clean, await fromAnotherMachine(clean));
  assert.throws(() => acquireDataDirLease(clean), /another machine/i);
  assert.equal(take(w, clean, true).release(), true);
});

test("on the real checks: cleared on a Mac's own disk, refused as before on Windows and Linux, where nothing says the folder is this computer's alone", async (t) => {
  const w = computer(t);
  const mine = ownRecord(w.profile).machine;
  const stale = await fromAnotherMachine(w.profile, randomBytes(16).toString("hex"));
  const file = plant(w.profile, stale);
  if (process.platform === "darwin" && typeof mine === "string") {
    assert.equal(take(w, w.profile).release(), true);
    assert.equal(w.logs.length, 1);
    return;
  }
  assert.throws(() => take(w, w.profile), /owned by a process on another machine/i);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), stale, "the record stays");
  assert.deepEqual(w.logs, []);
});

test("a folder something else can reach (a network or synced volume) keeps the record: another machine may be running on it", async (t) => {
  const w = computer(t);
  const stale = await fromAnotherMachine(w.profile);
  const file = plant(w.profile, stale);
  assert.throws(() => take(w, w.profile, false), /owned by a process on another machine/i);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), stale);
  assert.deepEqual(w.logs, []);
});

test("this machine's own records are never cleared: a server still running on the profile refuses a second one, and one that died is recovered as ever", async (t) => {
  const w = computer(t);
  const mine = ownRecord(w.profile);
  const file = plant(w.profile, { ...mine, token: randomUUID() });
  assert.throws(() => take(w, w.profile, true, mine.machine), /already using this data directory/i, "our own live pid stands in for a running server");
  assert.equal(existsSync(file), true);
  plant(w.profile, { ...mine, pid: await exitedPid(), token: randomUUID() });
  assert.equal(take(w, w.profile, true, mine.machine).release(), true, "a dead owner on this machine: recovered by the lease itself");
  assert.deepEqual(w.logs, [], "nothing was another computer's");
});

// A record with no machine id under another host name reads as "another machine" to the lease, but it may be this
// machine's own server, still running, written when the id could not be read: only a record that names another machine
// id is another machine's.
test("only proof clears a record: one with no machine id stays, and so does every record while this machine can't read its own id", async (t) => {
  const w = computer(t);
  const live = { ...ownRecord(w.profile), host: "this-mac-on-another-network.example.test", boot: randomUUID(), token: randomUUID() };
  for (const [what, record, machine] of [["a record with no machine id", { ...live, machine: null }, HERE], ["a record from before machine ids", Object.fromEntries(Object.entries(live).filter(([key]) => key !== "machine")), HERE],
    ["this machine without an id", { ...live, machine: THERE }, null], ["this machine's own id", { ...live, machine: HERE }, HERE]]) {
    const file = plant(w.profile, record), child = plant(path.join(w.profile, CHILD_DIR), record);
    assert.deepEqual(clearRecordsAnotherMachineLeftInOwnFolder(w.profile, { local: () => true, machine: () => machine }), [], what);
    for (const kept of [file, child]) assert.deepEqual(JSON.parse(readFileSync(kept, "utf8")), record, `${what}: the record stays, for the lease to judge`);
  }
  plant(w.profile, { ...live, machine: null });
  assert.throws(() => take(w, w.profile, true), /another machine/i, "and the lease refuses it as before");
  assert.deepEqual(w.logs, []);
});

test("the data folder and a named local environment keep the lease as it is: another machine's record there still refuses", async (t) => {
  const w = computer(t), named = path.join(w.parent, "work-environment");
  for (const dir of [w.dataDir, named]) {
    const stale = await fromAnotherMachine(dir);
    const file = plant(dir, stale);
    assert.throws(() => acquireOwnFolderLease(dir, { dataDir: w.dataDir, log: (line) => w.logs.push(line), clear: () => assert.fail("never asked to clear here") }), /owned by a process on another machine/i);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), stale);
  }
  assert.deepEqual(w.logs, []);
});

test("a record that can't be read is never guessed at: it stays, the log says so, and the lease refuses it", (t) => {
  const w = computer(t);
  mkdirSync(w.profile, { recursive: true });
  const file = path.join(w.profile, LEASE_NAME);
  writeFileSync(file, "{not json");
  assert.throws(() => take(w, w.profile, true), /lease is invalid/i);
  assert.equal(readFileSync(file, "utf8"), "{not json");
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0], /could not clear another computer's records/);
});

test("a record removed before an unreadable one stopped the clearing is still logged", async (t) => {
  const w = computer(t);
  const file = plant(w.profile, await fromAnotherMachine(w.profile));
  mkdirSync(path.join(w.profile, CHILD_DIR), { recursive: true });
  writeFileSync(path.join(w.profile, CHILD_DIR, LEASE_NAME), "{not json");
  assert.throws(() => take(w, w.profile, true), /lease is invalid/i);
  assert.equal(existsSync(file), false);
  assert.equal(w.logs.length, 2);
  assert.match(w.logs[0], /removed .*left by another computer/);
  assert.match(w.logs[1], /could not clear another computer's records/);
});
