import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { walkAll, type SyncFolder } from "./cloud-sync-store.ts";
import { createCloudSync, type CloudSync } from "./cloud-sync.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), renameSync: vi.fn(fs.renameSync) };
});
const { renameSync: rename } = await vi.importActual<typeof import("node:fs")>("node:fs");

const PC = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
let home: string, elsewhere: string, trash: string, sync: CloudSync, folder: SyncFolder;
const options = () => ({ dataDir: join(home, "data"), root: join(home, "Synced") });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omb-sync-stop-"));
  elsewhere = join(home, "elsewhere");
  trash = join(home, "data", "sync", "trash");
  sync = createCloudSync(options());
  folder = sync.register({ computerId: PC, computerName: "PC", pcPath: "/project", name: "Project" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(renameSync).mockImplementation(rename);
  sync.close();
  rmSync(home, { recursive: true, force: true });
});

const at = (path: string) => join(folder.cloudPath, ...path.split("/"));
const write = (root: string, path: string, text = path) => { const file = join(root, ...path.split("/")); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };
/** The shared folder's copy: files that hold their own path, in the order a walk meets them. */
function fill(count: number): string[] {
  const paths = Array.from({ length: count }, (_, i) => `d${i % 5}/${i}.txt`).sort();
  for (const path of paths) write(folder.cloudPath, path);
  // Windows can date a file some milliseconds ahead of Date.now(), and one dated after the stop stays where it is.
  if (process.platform === "win32") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return paths;
}
const rows = (sql: string) => sync.store.db.prepare(sql).all() as Array<Record<string, string>>;
const noted = () => rows("SELECT id FROM leaving").map((row) => row.id);
/** What is in the trash, in the order it came: every entry has its file, and every file its entry. */
function trashed(): string[] {
  const entries = rows("SELECT id, path FROM trash ORDER BY rowid");
  expect(readdirSync(trash).sort()).toEqual(entries.map((entry) => entry.id).sort());
  for (const { id, path } of entries) expect(readFileSync(join(trash, id!), "utf8")).toBe(path);
  return entries.map((entry) => entry.path!);
}
/** A server on the data the last one left, once it is done with what that one had begun. */
async function start(): Promise<void> {
  sync = createCloudSync(options());
  await vi.waitFor(() => expect(noted()).toEqual([]), { timeout: 10_000 });
}
/** Until `room()`, an index opened from here on takes no change, as on a disk that is full to the last byte. */
function fullDisk(): { room: () => void } {
  const { exec } = DatabaseSync.prototype;
  const full = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) { exec.call(this, "PRAGMA query_only = 1"); exec.call(this, sql); });
  return { room: () => { full.mockRestore(); sync.store.db.exec("PRAGMA query_only = 0"); } };
}
/** Another process stops the share, and is killed where `when` holds: before or after (`done`) a file `to` moves. */
function stopAndDie(when: string): void {
  sync.close();
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { renameSync } = fs, trash = ${JSON.stringify(trash)};
    let moved = 0;
    fs.renameSync = (from, to) => {
      const check = (done) => { if (${when}) process.kill(process.pid, "SIGKILL"); };
      check(false);
      renameSync(from, to);
      if (to.startsWith(trash)) moved++;
      check(true);
    };
    syncBuiltinESMExports();
    const { createCloudSync } = await import(${JSON.stringify(new URL("./cloud-sync.ts", import.meta.url).href)});
    await createCloudSync(${JSON.stringify(options())}).unregister(${JSON.stringify(folder.id)}, false);
  `], { encoding: "utf8", timeout: 30_000 });
  expect(child.status, child.stderr).not.toBe(0);
}

it.each([
  ["it was no longer listed", `done && to.endsWith("folders.json")`, 0],
  ["the first entries were saved", `to.startsWith(trash)`, 0],
  ["250 of 450 files had moved", `moved === 250`, 250],
  ["every file had moved", `moved === 450`, 450],
])("finishes a stop after a restart when the server was killed once %s", async (_, when, moved) => {
  const files = fill(450);
  stopAndDie(when);
  expect(readdirSync(trash)).toHaveLength(moved);
  await start();
  expect(trashed().sort()).toEqual(files);
  expect(existsSync(folder.cloudPath)).toBe(false);
  expect(await sync.summary()).toMatchObject({ folders: [], disk: { syncedBytes: 0 } });
});

it("goes on sharing a folder when the server was killed before it had saved that it no longer is", async () => {
  const files = fill(3);
  stopAndDie(`!done && to.endsWith("folders.json")`);
  await start();
  expect((await sync.files(folder.id)).map((file) => file.path)).toEqual(files);
  expect(trashed()).toEqual([]);
});

it("moves a large copy in steps that let others in, who never meet an entry without its file, and lists the last one first", async () => {
  const files = fill(450), add = sync.store.db.prepare("INSERT INTO files VALUES (?, ?, 1, 1, 'x')");
  sync.store.db.exec("BEGIN");
  for (let i = 0; i < 4_500; i++) add.run(folder.id, `${i}.txt`);
  sync.store.db.exec("COMMIT");
  const recorded = new Set<unknown>(), held: string[] = [];
  let working = true;
  const others = () => {
    if (!working) return;
    recorded.add(rows("SELECT COUNT(*) AS n FROM files")[0]!.n);
    held.push(`${rows("SELECT id FROM trash").length} entries, ${readdirSync(trash).length} files`);
    setImmediate(others);
  };
  vi.mocked(readdirSync).mockClear();
  setImmediate(others);
  try { await sync.unregister(folder.id, false); } finally { working = false; }
  expect([...recorded]).toEqual(expect.arrayContaining([2_500, 500, 0]));
  expect([...new Set(held)]).toEqual(["0 entries, 0 files", "200 entries, 200 files", "400 entries, 400 files", "450 entries, 450 files"]);
  expect(vi.mocked(readdirSync).mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith(folder.cloudPath))).toEqual([]);
  expect(trashed()).toEqual(files);
  expect(sync.trash().entries.map((entry) => entry.path)).toEqual(files.toReversed().slice(0, 200));
  expect(existsSync(folder.cloudPath)).toBe(false);
});

it("moves every other file when one can't be moved, and tries that one again at each start", async () => {
  const [first, stuck, last] = fill(3) as [string, string, string], warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (from === at(stuck)) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    rename(from, to);
  });
  await expect(sync.unregister(folder.id, false)).rejects.toMatchObject({ status: 503, body: { code: "EBUSY" } });
  expect(trashed()).toEqual([first, last]);
  sync.close();
  sync = createCloudSync(options());
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("EBUSY")));
  expect(noted()).toEqual([folder.id]);
  vi.mocked(renameSync).mockImplementation(rename);
  sync.close();
  await start();
  expect(trashed()).toEqual([first, last, stuck]);
  expect(existsSync(folder.cloudPath)).toBe(false);
});

it("moves nothing from a folder it can't read whole, and tries again at the next start", async () => {
  const files = fill(3);
  vi.spyOn(sync.store.walks, "walk").mockResolvedValueOnce({ found: [{ path: files[0] }], failed: { message: "input/output error", code: "EIO" } });
  await expect(sync.unregister(folder.id, false)).rejects.toMatchObject({ status: 503, body: { code: "EIO" } });
  expect(trashed()).toEqual([]);
  expect((await sync.summary()).folders).toEqual([]);
  sync.close();
  await start();
  expect(trashed()).toEqual(files);
});

it("loses sight of nothing when the disk fills up, and goes on at the next start", async () => {
  const files = fill(450);
  // Full from the first file on: the entries saved by then are the last that fit.
  vi.mocked(renameSync).mockImplementation((from, to) => { if (String(to).startsWith(trash)) sync.store.db.exec("PRAGMA max_page_count = 1"); rename(from, to); });
  await expect(sync.unregister(folder.id, false)).rejects.toMatchObject({ status: 503 });
  expect(trashed()).toEqual(files.slice(0, 200));
  expect(files.filter((path) => existsSync(at(path)))).toEqual(files.slice(200));
  vi.mocked(renameSync).mockImplementation(rename);
  sync.close();
  await start();
  expect(trashed()).toEqual(files);
});

it("still answers on a full disk after a restart in the middle, and finishes the stop once there is room, without another restart", async () => {
  const files = fill(450), warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stopAndDie("moved === 250");
  const { room } = fullDisk();
  sync = createCloudSync(options());
  expect((await sync.summary()).folders).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("on their way to the trash"));
  expect(readdirSync(trash)).toHaveLength(250);
  room();
  await sync.summary();
  await vi.waitFor(() => expect(noted()).toEqual([]), { timeout: 10_000 });
  expect(trashed().sort()).toEqual(files);
});

it("still answers on a full disk with an older version's index, and stops the share once there is room", async () => {
  const files = fill(3);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  sync.store.db.exec("DROP TABLE leaving");
  sync.close();
  const { room } = fullDisk();
  sync = createCloudSync(options());
  expect((await sync.summary()).folders).toMatchObject([{ id: folder.id }]);
  await expect(sync.unregister(folder.id, false)).rejects.toThrow();
  expect((await sync.summary()).folders).toMatchObject([{ id: folder.id }]);
  room();
  await sync.unregister(folder.id, false);
  expect(trashed()).toEqual(files);
});

it("doesn't call a stop done while there is no trash to move to", async () => {
  const files = fill(3);
  rmSync(trash, { recursive: true });
  await expect(sync.unregister(folder.id, false)).rejects.toMatchObject({ status: 503, body: { code: "ENOENT" } });
  expect(files.filter((path) => existsSync(at(path)))).toEqual(files);
  sync.close();
  await start();
  expect(trashed()).toEqual(files);
});

it("leaves what was restored or written there since the stop where it is, when it tries again after a restart", async () => {
  const [restored, stuck, last] = fill(3) as [string, string, string];
  vi.mocked(renameSync).mockImplementationOnce(rename).mockImplementationOnce(rename).mockImplementationOnce(() => { throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }); });
  await expect(sync.unregister(folder.id, false)).rejects.toMatchObject({ status: 503 });
  expect(trashed()).toEqual([restored, last]);
  await setTimeout(50);
  await sync.restore(rows(`SELECT id FROM trash WHERE path = '${restored}'`)[0]!.id);
  write(folder.cloudPath, "d1/new.txt");
  sync.close();
  await start();
  expect(trashed()).toEqual([last, stuck]);
  expect([restored, "d1/new.txt"].map((path) => existsSync(at(path)))).toEqual([true, true]);
});

/** Runs `change` once the folder is read, before a file moves. */
function afterWalk(change: () => void) {
  const { walk } = sync.store.walks;
  vi.spyOn(sync.store.walks, "walk").mockImplementationOnce(async (ask) => { const walked = await walk(ask); change(); return walked as never; });
}

it("moves a file as it is by then, and none that is gone or behind a link", async () => {
  for (const path of ["dir/x.txt", "gone.txt", "grown.txt"]) write(folder.cloudPath, path, "before");
  write(elsewhere, "x.txt");
  afterWalk(() => {
    write(folder.cloudPath, "grown.txt");
    for (const path of ["dir", "gone.txt"]) rmSync(at(path), { recursive: true });
    symlinkSync(elsewhere, at("dir"), "junction");
  });
  await sync.unregister(folder.id, false);
  expect(trashed()).toEqual(["grown.txt"]);
  expect(sync.trash().entries[0]).toMatchObject({ folderId: folder.id, path: "grown.txt", size: "grown.txt".length });
  expect(readdirSync(elsewhere)).toEqual(["x.txt"]);
});

it("touches nothing behind a link that takes the folder's place", async () => {
  fill(3);
  for (const path of ["d0/0.txt", "d1/1.txt"]) write(elsewhere, path);
  mkdirSync(join(elsewhere, "empty"));
  afterWalk(() => { rmSync(folder.cloudPath, { recursive: true }); symlinkSync(elsewhere, folder.cloudPath, "junction"); });
  await sync.unregister(folder.id, false);
  walkAll({ kind: "prune", root: folder.cloudPath });
  expect(trashed()).toEqual([]);
  expect(readdirSync(elsewhere).sort()).toEqual(["d0", "d1", "empty"]);
});

it("removes an empty copy at once, so a repository cloned meanwhile finds no place to land in", async () => {
  const walk = vi.spyOn(sync.store.walks, "walk");
  await sync.unregister(folder.id, false);
  expect(existsSync(folder.cloudPath)).toBe(false);
  expect(walk).not.toHaveBeenCalled();
});

it.each([["with files", 3], ["still empty", 0]])("leaves a place alone that is shared again, %s", async (_, count) => {
  const files = fill(count);
  sync.store.db.prepare("INSERT INTO leaving VALUES ('shared before', ?, ?)").run(folder.cloudPath, Date.now() + 1_000);
  sync.close();
  await start();
  expect((await sync.files(folder.id)).map((file) => file.path)).toEqual(files);
  expect(trashed()).toEqual([]);
});

it("keeps the copy where it is when asked to, and forgets what was recorded of it", async () => {
  const files = fill(3);
  await sync.files(folder.id);
  await sync.unregister(folder.id, true);
  expect(rows("SELECT * FROM files")).toEqual([]);
  sync.close();
  await start();
  expect(trashed()).toEqual([]);
  expect(files.filter((path) => existsSync(at(path)))).toEqual(files);
});

it("keeps the copy also when a stop that was to move it failed before", async () => {
  const files = fill(3);
  vi.spyOn(sync.store, "saveFolders").mockImplementationOnce(() => { throw new Error("no space left on device"); });
  await expect(sync.unregister(folder.id, false)).rejects.toThrow("no space left on device");
  await sync.unregister(folder.id, true);
  sync.close();
  await start();
  expect(trashed()).toEqual([]);
  expect(files.filter((path) => existsSync(at(path)))).toEqual(files);
});
