import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SyncPathError, insideFolder, syncRoot } from "./cloud-sync-paths.ts";
import { CloudSyncStore, syncedFolders, type SyncFolder } from "./cloud-sync-store.ts";

const PC = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const scratch: string[] = [];
const stores: CloudSyncStore[] = [];
function setup() {
  const home = mkdtempSync(join(tmpdir(), "omb-sync-store-"));
  scratch.push(home);
  const dataDir = join(home, ".openmausbot");
  mkdirSync(dataDir);
  const store = new CloudSyncStore({ dataDir, now: () => 1_000 });
  stores.push(store);
  return { home, dataDir, store };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What the whole list says of a folder, but for when it last changed. */
function inWholeList(listed: SyncFolder[], id: string) {
  const { newestMs: _, ...folder } = listed.find((entry) => entry.id === id) ?? {};
  return "id" in folder ? folder : undefined;
}

it("puts synced folders beside the data folder unless OMB_SYNC_ROOT says otherwise", () => {
  expect(syncRoot("/data/.openmausbot", {})).toBe(join("/data", "Synced"));
  expect(syncRoot("/data/.openmausbot", { OMB_SYNC_ROOT: "/mnt/sync" })).toBe("/mnt/sync");
});

it("keeps a lent folder's copy in the data folder, out of bots' reach and the prompt; a copy kept before stays where it is", () => {
  const { home, dataDir, store } = setup();
  const lent = store.register({ computerId: PC, computerName: "Ash-MBP", pcPath: "/Users/ash/Notes", name: "Notes", lent: true });
  expect(lent.cloudPath).toBe(join(dataDir, "sync", "lent", "Ash-MBP", "Notes"));
  expect(lent.lent).toBe(true);
  const before = store.register({ computerId: PC, computerName: "Ash-MBP", pcPath: "/Users/ash/Clients", name: "Clients" });
  expect(before.cloudPath).toBe(join(home, "Synced", "Ash-MBP", "Clients"));
  expect(store.register({ computerId: PC, computerName: "Ash-MBP", pcPath: "/Users/ash/Clients", name: "Clients", lent: true }).id).toBe(before.id);
  expect(syncedFolders(dataDir).map((folder) => folder.cloudPath)).toEqual([before.cloudPath]);
  // Its copy gone, a lent folder is copied again where bots can't read it.
  rmSync(before.cloudPath, { recursive: true });
  expect(store.register({ computerId: PC, computerName: "Ash-MBP", pcPath: "/Users/ash/Clients", name: "Clients", lent: true }).cloudPath).toBe(join(dataDir, "sync", "lent", "Ash-MBP", "Clients"));
});

it("registers a PC folder once, under that computer's own folder, and creates it", () => {
  const { home, store } = setup();
  const first = store.register({ computerId: PC, computerName: "Ash-PC", pcPath: "C:\\Users\\Ash\\Documents\\PA", name: "PA" });
  expect(first.cloudPath).toBe(join(home, "Synced", "Ash-PC", "PA"));
  expect(existsSync(first.cloudPath)).toBe(true);
  expect(store.register({ computerId: PC, computerName: "Ash-PC", pcPath: "c:\\users\\ash\\documents\\pa", name: "PA" }).id).toBe(first.id);
  const second = store.register({ computerId: PC, computerName: "Ash-PC", pcPath: "D:\\Work\\PA", name: "PA" });
  expect(second.cloudPath).toBe(join(home, "Synced", "Ash-PC", "PA (2)"));
  const other = store.register({ computerId: OTHER, computerName: "Ash-PC", pcPath: "/Users/ash/PA", name: "PA" });
  expect(other.cloudPath).toBe(join(home, "Synced", "Ash-PC (2)", "PA"));
  expect(store.pcFolders().map((folder) => folder.id)).toEqual([first.id, second.id, other.id]);
  expect(syncedFolders(store.dataDir)).toEqual([
    { computerName: "Ash-PC", pcPath: "C:\\Users\\Ash\\Documents\\PA", cloudPath: first.cloudPath },
    { computerName: "Ash-PC", pcPath: "D:\\Work\\PA", cloudPath: second.cloudPath },
    { computerName: "Ash-PC", pcPath: "/Users/ash/PA", cloudPath: other.cloudPath },
  ]);
  expect(store.unregister(second.id)?.id).toBe(second.id);
  expect(store.folder(second.id)).toBeUndefined();
});

it("offers a bot's conversation folder only once it holds a file", async () => {
  const { dataDir, store } = setup();
  mkdirSync(join(dataDir, "task-workspaces", "bot1", "thread1"), { recursive: true });
  mkdirSync(join(dataDir, "task-workspaces", "bot1", "thread2", "node_modules"), { recursive: true });
  writeFileSync(join(dataDir, "task-workspaces", "bot1", "thread2", "node_modules", "x.js"), "skipped");
  expect(await store.botFolders()).toEqual([]);
  writeFileSync(join(dataDir, "task-workspaces", "bot1", "thread1", "report.md"), "# Report");
  expect(await store.botFolders()).toEqual([{ id: "bot-bot1-thread1", kind: "bot", botId: "bot1", threadId: "thread1", cloudPath: join(dataDir, "task-workspaces", "bot1", "thread1"), newestMs: expect.any(Number) }]);
});

it("dates a bot's folder by the newest of itself and what sits directly in it", async () => {
  const { dataDir, store } = setup();
  const dir = join(dataDir, "task-workspaces", "bot1", "thread1");
  mkdirSync(join(dir, "sub"), { recursive: true });
  for (const name of ["a.md", "b.md", join("sub", "deep.md")]) writeFileSync(join(dir, name), "x");
  const dated = async (times: Record<string, number>) => {
    for (const [name, seconds] of Object.entries(times)) utimesSync(join(dir, name), seconds, seconds);
    return (await store.folders()).map((folder) => folder.newestMs);
  };
  expect(await dated({ "a.md": 3_000, "b.md": 2_000, [join("sub", "deep.md")]: 9_000, sub: 1_000, ".": 1_000 })).toEqual([3_000_000]);
  expect(await dated({ sub: 4_000 })).toEqual([4_000_000]);
  expect(await dated({ ".": 5_000 })).toEqual([5_000_000]);
});

it("finds one folder by its id exactly as the whole list would", async () => {
  const { home, dataDir, store } = setup();
  const base = join(dataDir, "task-workspaces");
  const outside = join(home, "outside");
  mkdirSync(join(outside, "a"), { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "x");
  writeFileSync(join(outside, "a", "secret.txt"), "x");

  // Every split of these on "-" is a bot and a conversation, so several pairs give the same id.
  const names = ["a", "b", "a-b", "b-a", "a-a", "a-b-a", "-", "a-", "-a", "A", "é", "a.b", "a b", "x".repeat(129)];
  const kinds = ["file", "empty", "nested", "skipped", "link inside", "is a link", "is a file"] as const;
  names.forEach((botId, b) => {
    if (existsSync(join(base, botId))) return;
    mkdirSync(join(base, botId), { recursive: true });
    names.forEach((threadId, t) => {
      const dir = join(base, botId, threadId);
      if (existsSync(dir)) return;
      const kind = kinds[(b * 3 + t) % kinds.length]!;
      if (kind === "is a link") { symlinkSync(outside, dir, "junction"); return; }
      if (kind === "is a file") { writeFileSync(dir, "x"); return; }
      mkdirSync(dir);
      if (kind === "file") writeFileSync(join(dir, "report.md"), "x");
      if (kind === "nested") { mkdirSync(join(dir, "sub")); writeFileSync(join(dir, "sub", "report.md"), "x"); }
      if (kind === "skipped") { mkdirSync(join(dir, "node_modules")); writeFileSync(join(dir, "node_modules", "x.js"), "x"); writeFileSync(join(dir, "Thumbs.db"), "x"); }
      if (kind === "link inside") symlinkSync(outside, join(dir, "link"), "junction");
    });
  });
  symlinkSync(outside, join(base, "linked"), "junction");
  writeFileSync(join(base, "file"), "x");
  const pc = store.register({ computerId: PC, computerName: "Ash-PC", pcPath: "/Users/ash/PA", name: "PA" });
  store.saveFolders([pc, { ...pc, id: "bot-a-a", pcPath: "/Users/ash/B" }]);

  const listed = await store.folders();
  const ids = listed.map((folder) => folder.id);
  expect(new Set(ids).size).toBeLessThan(ids.length);
  const pairs = [...names, "linked", "file", "missing"].flatMap((botId) => [...names, "secret.txt"].map((threadId) => `bot-${botId}-${threadId}`));
  const asked = [...ids, ...pairs, ...[...ids, ...pairs].map((id) => id.toUpperCase().replace("BOT-", "bot-")), ...ids.map((id) => id.replace("bot-", "BOT-")),
    "", "bot", "bot-", "bot--", "bot-a", "bot-a-", "bot-a-.", "bot-a-..", "bot-..-task-workspaces", "bot-.-a", "bot-../a-b", "bot-a-../b/a", "bot-a-b/sub", "bot-a-b/", "bot-a-\0", "bot-linked-a", outside];
  for (const id of asked) expect(store.folder(id), id).toEqual(inWholeList(listed, id));
});

it("follows every change to the folders as the whole list does", async () => {
  const { home, dataDir, store } = setup();
  const at = (...parts: string[]) => join(dataDir, "task-workspaces", ...parts);
  const ids = ["bot-a-b-c", "bot-a-t", "bot-b-t", "bot-a-t2", "bot-A-t"];
  let pc = "";
  const found = async () => {
    const listed = await store.folders();
    return [...ids, pc].map((id) => {
      const folder = store.folder(id);
      expect(folder, id).toEqual(inWholeList(listed, id));
      return folder ? `${folder.botId ?? "pc"}/${folder.threadId ?? ""}` : null;
    });
  };
  const steps: Array<[string, () => void, Array<string | null>]> = [
    ["nothing yet", () => {}, [null, null, null, null, null, null]],
    ["empty folders", () => { mkdirSync(at("a", "t"), { recursive: true }); mkdirSync(at("a-b", "c"), { recursive: true }); mkdirSync(at("b"), { recursive: true }); }, [null, null, null, null, null, null]],
    ["first files", () => { writeFileSync(at("a", "t", "x.md"), "x"); writeFileSync(at("a-b", "c", "x.md"), "x"); }, ["a-b/c", "a/t", null, null, null, null]],
    ["another pair takes the same id", () => { mkdirSync(at("a", "b-c")); writeFileSync(at("a", "b-c", "x.md"), "x"); }, ["a/b-c", "a/t", null, null, null, null]],
    ["the first pair is emptied", () => rmSync(at("a", "b-c", "x.md")), ["a-b/c", "a/t", null, null, null, null]],
    ["renamed", () => renameSync(at("a", "t"), at("a", "t2")), ["a-b/c", null, null, "a/t2", null, null]],
    ["moved to another bot", () => renameSync(at("a", "t2"), at("b", "t")), ["a-b/c", null, "b/t", null, null, null]],
    ["replaced by a link", () => { renameSync(at("b", "t"), join(home, "away")); symlinkSync(join(home, "away"), at("b", "t"), "junction"); }, ["a-b/c", null, null, null, null, null]],
    ["deleted", () => rmSync(at("a-b"), { recursive: true }), [null, null, null, null, null, null]],
    ["shared from a computer", () => { pc = store.register({ computerId: PC, computerName: "PC", pcPath: "/p", name: "P" }).id; }, [null, null, null, null, null, "pc/"]],
    ["no longer shared", () => { store.unregister(pc); }, [null, null, null, null, null, null]],
  ];
  for (const [name, change, expected] of steps) { change(); expect(await found(), name).toEqual(expected); }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("finds folders it cannot read as the whole list would", async () => {
  const { dataDir, store } = setup();
  const shut = [["hidden", "t"], ["bot", "hidden"], ["bot", "open"]].map(([botId, threadId]) => join(dataDir, "task-workspaces", botId!, threadId!));
  for (const dir of shut) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "report.md"), "x"); }
  const locked = [join(dataDir, "task-workspaces", "hidden"), shut[1]!];
  chmodSync(locked[0]!, 0o300);
  chmodSync(locked[1]!, 0o000);
  try {
    const listed = await store.folders();
    expect(listed.map((folder) => folder.id)).toEqual(["bot-bot-hidden", "bot-bot-open"]);
    for (const id of ["bot-hidden-t", "bot-bot-hidden", "bot-bot-open"]) expect(store.folder(id), id).toEqual(inWholeList(listed, id));
  } finally { for (const dir of locked) chmodSync(dir, 0o700); }
});

it("resolves a path only inside its folder, never through a link", () => {
  const { home } = setup();
  const folder = join(home, "f");
  mkdirSync(join(folder, "real"), { recursive: true });
  symlinkSync(home, join(folder, "link"));
  expect(insideFolder(folder, "real/a.txt")).toBe(join(folder, "real", "a.txt"));
  for (const bad of ["../x", "/etc/passwd", "a\\b", "link/a.txt"]) expect(() => insideFolder(folder, bad)).toThrow(SyncPathError);
});

it("lists a folder with hashes, hashing again only what changed", async () => {
  const { store } = setup();
  const folder = store.register({ computerId: PC, computerName: "Ash-PC", pcPath: "/Users/ash/PA", name: "PA" });
  mkdirSync(join(folder.cloudPath, "sub"));
  const file = join(folder.cloudPath, "sub", "a.txt");
  writeFileSync(file, "one");
  utimesSync(file, new Date(1_000), new Date(1_000));
  writeFileSync(join(folder.cloudPath, "Thumbs.db"), "litter");
  symlinkSync("/etc/hosts", join(folder.cloudPath, "link.txt"));
  const [first] = await store.list(folder);
  expect(first).toMatchObject({ path: "sub/a.txt", size: 3, sha256: "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed" });
  writeFileSync(file, "two");
  utimesSync(file, new Date(1_000), new Date(1_000));
  expect((await store.list(folder))[0]!.sha256).toBe(first!.sha256);
  utimesSync(file, new Date(5_000), new Date(5_000));
  expect((await store.list(folder))[0]!.sha256).not.toBe(first!.sha256);
  expect(await store.bytesByKind()).toEqual({ pc: 3, bot: 0 });
});

it("keeps a removed file in the trash for 30 days", async () => {
  let now = 1_000;
  const home = mkdtempSync(join(tmpdir(), "omb-sync-trash-"));
  scratch.push(home);
  const store = new CloudSyncStore({ dataDir: join(home, ".openmausbot"), now: () => now });
  stores.push(store);
  const folder = store.register({ computerId: PC, computerName: "PC", pcPath: "/p", name: "P" });
  writeFileSync(join(folder.cloudPath, "a.txt"), "hello");
  await store.list(folder);
  const entry = store.toTrash(folder, "a.txt", join(folder.cloudPath, "a.txt"));
  expect(existsSync(join(folder.cloudPath, "a.txt"))).toBe(false);
  expect(store.trash()).toEqual([{ id: entry.id, folderId: folder.id, path: "a.txt", size: 5, deletedAt: 1_000 }]);
  expect(store.trashBytes()).toBe(5);
  expect(readFileSync(store.trashEntry(entry.id)!.file, "utf8")).toBe("hello");
  expect(await store.current(folder, "a.txt")).toBeNull();
  now += 29 * 86_400_000;
  await store.sweepTrash();
  expect(store.trash()).toHaveLength(1);
  now += 2 * 86_400_000;
  await store.sweepTrash();
  expect(store.trash()).toEqual([]);
  expect(store.trashBytes()).toBe(0);
});
