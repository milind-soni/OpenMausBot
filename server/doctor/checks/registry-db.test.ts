import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { openRegistryDb } from "../../registry-db.ts";
import type { DoctorContext } from "../types.ts";
import { registryDbCheck } from "./registry-db.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const ctx = (dataDir: string): DoctorContext => ({ dataDir, version: "0.1.197", mode: "command", now: Date.now, startedAt: Date.now(), pidAlive: () => false });

describe("the doctor's look at registry.db", () => {
  it("is fine without one, with a sound one, and with one from a later release", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-doctor-rows-")); dirs.push(dataDir);
    expect(registryDbCheck().check(ctx(dataDir))).toMatchObject({ status: "ok" });
    openRegistryDb(dataDir).close();
    expect(registryDbCheck().check(ctx(dataDir))).toMatchObject({ status: "ok", summary: expect.stringContaining("sound") });
    const db = new DatabaseSync(join(dataDir, "registry.db")); db.exec("PRAGMA user_version = 9"); db.close();
    expect(registryDbCheck().check(ctx(dataDir))).toMatchObject({ status: "ok", summary: expect.stringContaining("later release") });
  });
  it("finds a damaged one, and its fix copies it to the backup and removes it (the JSON holds every thread)", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-doctor-rows-")); dirs.push(dataDir);
    writeFileSync(join(dataDir, "registry.db"), "not a database ".repeat(400));
    const finding = registryDbCheck().check(ctx(dataDir));
    expect(finding).toMatchObject({ status: "problem", fixable: true });
    // As the server starts, the file is not read (nothing reads a whole database before listening): the server finds it.
    expect(registryDbCheck().check({ ...ctx(dataDir), mode: "start" })).toMatchObject({ status: "ok", summary: expect.stringContaining("Left to the server") });
    const copied: string[] = [];
    const said = registryDbCheck().fix!(ctx(dataDir), finding, { copy: (_id: string, path: string) => { copied.push(path); } } as never);
    expect(said).toMatch(/Removed/);
    expect(copied).toEqual([join(dataDir, "registry.db")]);
    expect(existsSync(join(dataDir, "registry.db"))).toBe(false);
  });
});
