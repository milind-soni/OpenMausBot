import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createWorkspaceBackupSnapshot, stageWorkspaceBackup, stagedWorkspaceData } from "./workspace-backup.ts";
import { JOB_SCHEMA_SQL } from "./workspace-backup-job-store.ts";
import { snapshotCoreChunk } from "./workspace-backup-scanner.ts";

const io = vi.hoisted(() => ({ shortReads: false, shortWrites: false, saving: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readSync(...args: unknown[]) {
      const buffer = args[1];
      if (io.shortReads && Buffer.isBuffer(buffer) && [44, 16].includes(buffer.length) && typeof args[3] === "number") {
        args[3] = Math.min(args[3], 3);
      }
      return Reflect.apply(fs.readSync, fs, args);
    },
    writeSync(...args: unknown[]) {
      const buffer = args[1];
      if (io.shortWrites && Buffer.isBuffer(buffer) && buffer.length === 16) {
        return fs.writeSync(args[0] as number, buffer, 0, 3);
      }
      return Reflect.apply(fs.writeSync, fs, args);
    },
    // The temp file of a save (atomic.ts) that takes its real name right after the folder was listed.
    readdirSync(...args: unknown[]) {
      const names = Reflect.apply(fs.readdirSync, fs, args);
      return io.saving && args.length === 1 && String(args[0]).endsWith("source")
        ? [...names, "registry-history.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"] : names;
    },
  };
});

const homes: string[] = [];
afterEach(() => {
  io.shortReads = false;
  io.shortWrites = false;
  io.saving = false;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function roundTrip() {
  const home = mkdtempSync(join(tmpdir(), "omb-backup-io-"));
  homes.push(home);
  const source = join(home, "source"), destination = join(home, "destination");
  mkdirSync(source);
  mkdirSync(destination);
  writeFileSync(join(source, "note.txt"), "Workspace notes survive the complete backup.");
  const password = "backup-io-fixture-password";
  const saved = await createWorkspaceBackupSnapshot(source, { password });
  const staged = await stageWorkspaceBackup(destination, saved.path, { password });
  const { data } = stagedWorkspaceData(destination, staged.id);
  expect(readFileSync(join(data, "note.txt"), "utf8")).toBe("Workspace notes survive the complete backup.");
  return { home, source };
}

it("imports a complete encrypted backup when metadata reads return short chunks", async () => {
  io.shortReads = true;
  await roundTrip();
});

it("writes the complete authentication tag before reporting a successful export", async () => {
  io.shortWrites = true;
  await roundTrip();
});

it("neither kind of export stops when the server saves a file of its own meanwhile", async () => {
  io.saving = true;
  const { home, source } = await roundTrip();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(JOB_SCHEMA_SQL);
    await snapshotCoreChunk({ db, dataDir: source, jobDir: join(home, "job"), jobId: randomUUID(), salt: randomBytes(16), masterKey: randomBytes(32) });
    expect(db.prepare("SELECT path FROM entries").all()).toEqual([{ path: "note.txt" }]);
  } finally { db.close(); }
});
