import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commitCount } from "../electron/fixtures/cloud-sync-state-file.mjs";
import { createCloudSync, type CloudSync } from "./cloud-sync.ts";
import type { SyncFolder } from "./cloud-sync-store.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

const PC = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
const GB = 1024 ** 3;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
let home: string, sync: CloudSync, folder: SyncFolder;

const register = (pcPath: string) => sync.register({ computerId: PC, computerName: "PC", pcPath, name: "P" });
const open = () => createCloudSync({ dataDir: join(home, "data"), root: join(home, "Synced"), now: () => 1_000, statfs: () => ({ totalBytes: 10 * GB, freeBytes: 9 * GB }) });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omb-sync-listing-"));
  sync = open();
  folder = register("/p");
});
afterEach(() => {
  readAsUsual();
  sync.close();
  rmSync(home, { recursive: true, force: true });
});

const at = (path: string, dir = folder.cloudPath) => join(dir, ...path.split("/"));
function write(path: string, text: string, seconds = 1_000) {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), text);
  utimesSync(at(path), seconds, seconds);
}
const indexFile = () => join(home, "data", "sync", "index.db");
const rows = (id = folder.id) => Object.fromEntries((sync.store.db.prepare("SELECT path, sha256 FROM files WHERE folder = ? ORDER BY path").all(id) as Array<{ path: string; sha256: string }>).map((row) => [row.path, row.sha256]));
const listed = async () => Object.fromEntries((await sync.files(folder.id)).map((file) => [file.path, file.sha256]));

const readAsUsual = () => vi.mocked(fs.createReadStream).mockReset();
/** Runs `work` while a listing reads the file named `name`, before its bytes arrive. */
async function whileReading(name: string, work: () => void | Promise<void>) {
  const { createReadStream } = await vi.importActual<typeof fs>("node:fs");
  vi.mocked(fs.createReadStream).mockImplementation((path, options) => {
    if (basename(String(path)) !== name) return createReadStream(path, options);
    return Readable.from((async function* () { await work(); yield* createReadStream(path, options); })()) as fs.ReadStream;
  });
}
function filesRead() {
  const names = vi.mocked(fs.createReadStream).mock.calls.map(([path]) => basename(String(path)));
  vi.mocked(fs.createReadStream).mockClear();
  return names;
}
async function upload(path: string, text: string, baseSha256: string | null, id = folder.id) {
  const { uploadId } = sync.beginUpload(id, { path, size: Buffer.byteLength(text), sha256: sha(text), baseSha256 });
  await sync.writePart(uploadId, 0, (async function* () { yield Buffer.from(text); })());
  await sync.commit(uploadId);
}

it("commits once for everything a listing found, and not at all when nothing is new", async () => {
  for (let index = 0; index < 60; index++) write(`part-${index % 5}/${index}.txt`, `file ${index}`);
  const before = commitCount(indexFile());
  expect(Object.keys(await listed())).toHaveLength(60);
  expect(commitCount(indexFile()) - before).toBe(1);
  await listed();
  expect(commitCount(indexFile()) - before).toBe(1);

  rmSync(at("part-0"), { recursive: true });
  write("part-1/1.txt", "changed", 2_000);
  write("part-1/new.txt", "new");
  const found = await listed();
  expect(commitCount(indexFile()) - before).toBe(2);
  expect(Object.keys(found)).toHaveLength(49);
  expect(rows()).toEqual(found);
  expect(found["part-1/1.txt"]).toBe(sha("changed"));
});

it("keeps what a failed listing hashed and deletes no record on its word; the next one hashes only the rest", async () => {
  write("a.txt", "a, once");
  write("z.txt", "z");
  await listed();
  write("a.txt", "a", 2_000);
  write("b.txt", "b");
  write("c.txt", "c");
  rmSync(at("z.txt"));
  await whileReading("c.txt", () => { throw Object.assign(new Error("locked"), { code: "EACCES" }); });
  await expect(listed()).rejects.toMatchObject({ status: 503 });
  expect(rows()).toEqual({ "a.txt": sha("a"), "b.txt": sha("b"), "z.txt": sha("z") });

  readAsUsual();
  expect(await listed()).toEqual({ "a.txt": sha("a"), "b.txt": sha("b"), "c.txt": sha("c") });
  expect(filesRead()).toEqual(["c.txt"]);
  expect(rows()).toEqual({ "a.txt": sha("a"), "b.txt": sha("b"), "c.txt": sha("c") });
});

it("holds no transaction while it hashes, so a listing that fails takes nobody else's rows with it", async () => {
  const other = register("/other");
  write("a.txt", "a");
  write("b.txt", "b");
  let inside: boolean | null = null;
  await whileReading("b.txt", async () => {
    inside = sync.store.db.isTransaction;
    await upload("theirs.txt", "theirs", null, other.id);
    throw Object.assign(new Error("locked"), { code: "EACCES" });
  });
  await expect(listed()).rejects.toMatchObject({ status: 503 });
  expect(inside).toBe(false);
  expect(rows(other.id)).toEqual({ "theirs.txt": sha("theirs") });
});

it("undoes a save that fails halfway, and leaves the database ready for the next", async () => {
  write("a.txt", "a");
  write("b.txt", "b");
  sync.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON files WHEN NEW.path = 'b.txt' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await expect(listed()).rejects.toMatchObject({ status: 503 });
  expect(sync.store.db.isTransaction).toBe(false);
  expect(rows()).toEqual({});
  sync.store.db.exec("DROP TRIGGER full");
  await listed();
  expect(rows()).toEqual({ "a.txt": sha("a"), "b.txt": sha("b") });
});

it("records no hash for a file rewritten, removed or linked during the listing", async () => {
  write("changed.txt", "old 1");
  await listed();
  write("changed.txt", "old 2", 2_000);
  for (const name of ["linked.txt", "new.txt", "removed.txt"]) write(name, "old 2");
  write("self.txt", "old 2");
  await whileReading("self.txt", () => {
    write("changed.txt", "new 3", 3_000);
    write("new.txt", "new 3", 3_000);
    write("self.txt", "new 3", 3_000);
    rmSync(at("removed.txt"));
    fs.linkSync(at("linked.txt"), join(home, "elsewhere"));
  });
  await listed();
  expect(rows()).toEqual({});
  readAsUsual();
  const now = { "changed.txt": sha("new 3"), "new.txt": sha("new 3"), "self.txt": sha("new 3") };
  expect(await listed()).toEqual(now);
  expect(rows()).toEqual(now);
});

it("a folder that turns into a file during the listing costs only its own files their hash", async () => {
  write("kept.txt", "kept");
  write("sub/lost.txt", "lost");
  write("zz.txt", "last");
  await whileReading("zz.txt", () => {
    rmSync(at("sub"), { recursive: true });
    write("sub", "a file now");
  });
  await listed();
  expect(rows()).toEqual({ "kept.txt": sha("kept"), "zz.txt": sha("last") });
});

it("leaves the rows uploads and removals write during a listing as they are", async () => {
  write("back.txt", "back");
  write("known.txt", "known");
  await listed();
  rmSync(at("back.txt"));
  write("deleted.txt", "deleted");
  write("fresh.txt", "fresh");
  write("known.txt", "edited", 2_000);
  write("last.txt", "last");
  write("just-as-old.txt", "ours");
  await whileReading("last.txt", async () => {
    await upload("back.txt", "uploaded", null);
    await upload("fresh.txt", "uploaded", sha("fresh"));
    await upload("known.txt", "uploaded", sha("edited"));
    await sync.ops(folder.id, { ops: [{ op: "delete", path: "deleted.txt", baseSha256: sha("deleted") }] });
    writeFileSync(at("just-as-old.txt"), "them");
    utimesSync(at("just-as-old.txt"), 1_000, 1_000);
    sync.store.remember(folder, { path: "just-as-old.txt", size: 4, mtimeMs: 1_000_000, sha256: sha("them") });
  });
  await listed();
  const theirs = { "back.txt": sha("uploaded"), "fresh.txt": sha("uploaded"), "known.txt": sha("uploaded"), "last.txt": sha("last"), "just-as-old.txt": sha("them") };
  expect(rows()).toEqual(theirs);
  readAsUsual();
  expect(await listed()).toEqual(theirs);
  expect(filesRead()).toEqual([]);
});

it("records nothing for a folder that stopped syncing during its listing", async () => {
  write("a.txt", "a");
  write("b.txt", "b");
  await whileReading("b.txt", () => sync.unregister(folder.id, true));
  await listed();
  expect(existsSync(at("a.txt"))).toBe(true);
  expect(rows()).toEqual({});
});

const KILLED_LISTING = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const [module, dataDir, root, id, moment] = process.argv.slice(1);
  const { createReadStream, lstatSync } = fs;
  const die = () => process.kill(process.pid, "SIGKILL");
  let read = 0, clock = 0, store;
  fs.createReadStream = (...args) => { clock += 100; if (++read === 25 && moment === "hashing") die(); return createReadStream(...args); };
  fs.lstatSync = (...args) => { if (read === 20 && moment === "saving" && store.db.isTransaction) die(); return lstatSync(...args); };
  syncBuiltinESMExports();
  const { CloudSyncStore } = await import(module);
  store = new CloudSyncStore({ dataDir, root, now: () => clock });
  await store.list(store.folder(id));
  console.log("finished");
`;

it.each([{ moment: "hashing", kept: 20 }, { moment: "saving", kept: 10 }])("keeps the finished saves of a listing killed while $moment", async ({ moment, kept }) => {
  for (let index = 10; index < 40; index++) write(`${index}.txt`, `file ${index}`);
  sync.close();
  const store = new URL("./cloud-sync-store.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", KILLED_LISTING, store, join(home, "data"), join(home, "Synced"), folder.id, moment], { encoding: "utf8" });
  expect(child.stdout, child.stderr).toBe("");
  sync = open();
  const all = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`${index + 10}.txt`, sha(`file ${index + 10}`)]));
  expect(rows()).toEqual(Object.fromEntries(Object.entries(all).slice(0, kept)));
  filesRead();
  expect(await listed()).toEqual(all);
  expect(filesRead()).toHaveLength(30 - kept);
  expect(rows()).toEqual(all);
});

it("leaves the database as an older version opens and writes it", async () => {
  write("a.txt", "a");
  await listed();
  sync.close();
  const db = new DatabaseSync(indexFile());
  try {
    expect({ ...db.prepare("PRAGMA user_version").get() }).toEqual({ user_version: 0 });
    expect({ ...db.prepare("PRAGMA journal_mode").get() }).toEqual({ journal_mode: "delete" });
    expect(db.prepare("PRAGMA table_info(files)").all().map((column) => `${column.name} ${column.type}`)).toEqual(["folder TEXT", "path TEXT", "size INTEGER", "mtime REAL", "sha256 TEXT"]);
    db.prepare("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?)").run(folder.id, "a.txt", 1, 1_000_000, sha("a"));
  } finally { db.close(); }
  sync = open();
  filesRead();
  expect(await listed()).toEqual({ "a.txt": sha("a") });
  expect(filesRead()).toEqual([]);
});
