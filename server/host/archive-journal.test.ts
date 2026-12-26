import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { archiveJournal, sameArchive, type ArchiveSnapshot } from "./archive-journal.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "archive-read-"));
  dirs.push(dir);
  return { dir, folder: join(dir, "archive-reads"), journal: archiveJournal(dir) };
}
const snapshot = {
  threadId: "thread", newest: "reply", cursor: "reply", target: { kind: "room" as const, id: "room" },
  viewer: { kind: "team" as const, shared: true, person: "hashed", revision: "manual", items: ["copy"] },
};

it("persists only the read snapshot before archive and keeps a failed read for restart", () => {
  const { dir, folder, journal } = fixture();
  const extra = { ...snapshot, session: "excluded" };
  const id = journal.prepare(extra);
  const file = join(folder, id + ".json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, ...snapshot });
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  const second = journal.prepare(snapshot);
  const apply = vi.fn((key: string) => { if (key === id) throw new Error("storage"); });
  expect(archiveJournal(dir).recover(apply)).toBe(1);
  expect(apply).toHaveBeenCalledWith(second, snapshot);
  expect(readdirSync(folder)).toEqual([id + ".json"]);
  const retry = vi.fn();
  expect(archiveJournal(dir).recover(retry)).toBe(0);
  expect(retry).toHaveBeenCalledExactlyOnceWith(id, snapshot);
  expect(readdirSync(folder)).toEqual([]);
});

it("leaves corrupt and unknown records intact without applying them", () => {
  const { folder, journal } = fixture();
  const file = join(folder, journal.prepare(snapshot) + ".json");
  const apply = vi.fn();
  for (const contents of ["{", '{"version":2}', '{"version":1}']) {
    writeFileSync(file, contents);
    expect(journal.recover(apply)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(contents);
  }
  expect(apply).not.toHaveBeenCalled();
});

it("reports storage failure before returning a generation", () => {
  const { dir, journal } = fixture();
  writeFileSync(join(dir, "archive-reads"), "occupied");
  expect(() => journal.prepare(snapshot)).toThrow();
});

it("does not replay over a later unread mark, changed audience, new reply or reopened task", () => {
  const { dir, journal } = fixture();
  const id = journal.prepare(snapshot);
  const current = { ...snapshot, archiveReadId: id, archivedAt: 123 };
  const apply = vi.fn((key: string, saved: ArchiveSnapshot) => {
    expect(sameArchive(key, saved, current)).toBe(true);
    for (const change of [
      { archiveReadId: "another" }, { archivedAt: undefined }, { newest: "new" }, { cursor: "edit" },
      { viewer: { ...snapshot.viewer, shared: false } },
      { viewer: { ...snapshot.viewer, person: "other" } },
      { viewer: { ...snapshot.viewer, revision: "later" } },
      { target: { kind: "bot" as const, id: "room" } },
    ]) expect(sameArchive(key, saved, { ...current, ...change })).toBe(false);
  });
  expect(archiveJournal(dir).recover(apply)).toBe(0);
  expect(apply).toHaveBeenCalledOnce();
});
