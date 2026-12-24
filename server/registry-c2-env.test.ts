// The desktop's one-shot recovery request (registry-recovery-env.ts): OMB_REGISTRY_RECOVERY acts only against the stop
// it answers, once, and is never left in the server's environment.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { asideFaults } from "./registry-aside.ts";
import { registryDbPath } from "./registry-db.ts";
import { applyRegistryRecovery, REGISTRY_BACKUPS_DIR } from "./registry-recovery.ts";

import { FlippedRegistry } from "./registry-flipped.ts";
import { writeGenerationFile } from "./registry-generation.ts";
import { applyRecoveryRequest, REGISTRY_RECOVERY_ENV, takeRecoveryRequest } from "./registry-recovery-env.ts";
import { openStoreOrStop } from "./registry-start.ts";
import { readRegistryStop, REGISTRY_RETRY_EXIT_CODE, REGISTRY_STOP_EXIT_CODE } from "./registry-stop.ts";
import type { BotRecord } from "./store.ts";
import { seedFlipped } from "./testing/flipped-folder.ts";

class Exit extends Error {
  readonly code: number;
  constructor(code: number) { super(`exit ${code}`); this.code = code; }
}
const dirs: string[] = [], open: FlippedRegistry[] = [], lines: string[] = [];
const makeDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-c2-env-")); dirs.push(dir); return dir; };
/** One server start with the variable set to `request` (as a service file or a shell would leave it on every start). */
function start(dir: string, request: string | null): BotRecord[] | number {
  for (const one of open.splice(0)) one.close();
  try {
    return openStoreOrStop(dir, () => {
      const reg = new FlippedRegistry(undefined, { dataDir: dir, log: () => {} });
      open.push(reg);
      const bots = reg.loadBots();
      reg.loadGroups();
      return bots;
    }, { log: (line) => lines.push(line), exit: (code) => { throw new Exit(code); }, beforeOpen: (folder) => { applyRecoveryRequest(folder, request, (line) => lines.push(line)); } });
  } catch (error) {
    if (error instanceof Exit) return error.code;
    throw error;
  }
}
const aside = (dir: string) => readdirSync(dir).filter((name) => name.includes(".aside-"));
const older = (dir: string, generation = 12) => writeGenerationFile(dir, { database: "db-test-1", generation }, false);
const titles = (result: BotRecord[] | number) => Array.isArray(result) ? result[0]!.tasks!.map((task) => task.title) : result;

afterEach(() => {
  for (const one of open.splice(0)) one.close();
  lines.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("OMB_REGISTRY_RECOVERY", () => {
  it("is taken out of the environment when it is read, so no child of the server inherits it", () => {
    const env: NodeJS.ProcessEnv = { [REGISTRY_RECOVERY_ENV]: " keep-rows:abc ", PATH: "/bin" };
    expect(takeRecoveryRequest(env)).toBe("keep-rows:abc");
    expect(env).toEqual({ PATH: "/bin" });
    expect(takeRecoveryRequest(env)).toBeNull();
    expect(process.env[REGISTRY_RECOVERY_ENV], "the module took this process's own at load").toBeUndefined();
    const source = readFileSync(new URL("./registry-recovery-env.ts", import.meta.url), "utf8");
    expect(source).toMatch(/^const atLoad = takeRecoveryRequest\(\);$/m);
  });

  it("left set on a healthy folder across three starts changes nothing (the reviewer's reproduction)", () => {
    const dir = makeDir();
    seedFlipped(dir);
    const before = readdirSync(dir).sort();
    for (const request of ["restore-copy", "restore-copy:0123456789abcdef", "before-rows:0123456789abcdef"]) {
      for (let restart = 0; restart < 3; restart++) expect(titles(start(dir, request))).toEqual(["Hello", "Second"]);
    }
    expect(aside(dir)).toEqual([]);
    expect(readdirSync(dir).filter((name) => !/-(wal|shm)$/.test(name)).sort()).toEqual(before.filter((name) => !/-(wal|shm)$/.test(name)));
    expect(lines.filter((line) => line.includes("was ignored")).length).toBe(9);
    expect(lines.join("\n")).toContain("this folder has not stopped");
  });

  it("acts only with the id of the stop it answers and a choice that stop offers", () => {
    const dir = makeDir();
    seedFlipped(dir);
    older(dir);
    expect(start(dir, null)).toBe(REGISTRY_STOP_EXIT_CODE);
    const stop = readRegistryStop(dir)!;
    for (const request of ["keep-rows", "keep-rows:", `take-inline:${stop.id}`, `restore-copy:${stop.id}`, "keep-rows:0000000000000000", `delete-everything:${stop.id}`]) {
      expect(start(dir, request), request).toBe(REGISTRY_STOP_EXIT_CODE);
    }
    expect(aside(dir)).toEqual([]);
    expect(readRegistryStop(dir)!.id, "refused requests leave the stop as it was").toBe(stop.id);
    expect(titles(start(dir, `keep-rows:${stop.id}`))).toEqual(["Hello", "Second"]);
    expect(lines.at(-1)).toMatch(/\[registry-recovery\] keep-rows: Kept the conversations/);
  });

  it("a value left standing answers one stop: a later stop of the same folder is not answered by it", () => {
    const dir = makeDir();
    seedFlipped(dir);
    older(dir);
    start(dir, null);
    const request = `keep-rows:${readRegistryStop(dir)!.id}`;
    expect(titles(start(dir, request))).toEqual(["Hello", "Second"]);
    for (const one of open.splice(0)) one.close();
    // The folder stops again, for the same kind of reason, with the variable still set in the service's environment.
    older(dir, 40);
    expect(start(dir, request)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(start(dir, request)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(readRegistryStop(dir)!.id).not.toBe(request.split(":")[1]);
    expect(aside(dir), "it acted once").toHaveLength(1);
    // The first of those starts found no stop recorded yet; the second found the new one, with another id.
    expect(lines.filter((line) => line.includes("was ignored")).map((line) => /ignored: (.*)\. Nothing/.exec(line)![1])).toEqual(["this folder has not stopped", "it answers an earlier stop of this folder"]);
  });

  it("a choice that cannot be applied changes nothing and is recorded for the page that asked", () => {
    const dir = makeDir();
    seedFlipped(dir);
    older(dir);
    start(dir, null);
    const stop = readRegistryStop(dir)!;
    // The stop offered keep-rows; by the time it is pressed the database is gone, so the choice can no longer work.
    for (const name of readdirSync(dir)) if (name.startsWith("registry.db")) rmSync(join(dir, name));
    expect(applyRecoveryRequest(dir, `keep-rows:${stop.id}`, (line) => lines.push(line))).toBe("failed");
    expect(readRegistryStop(dir)).toMatchObject({ id: stop.id, failed: { choice: "keep-rows" } });
    expect(aside(dir)).toEqual([]);
  });

  it("the undo of a started choice that will not finish can be pressed: the database it moved aside is back", () => {
    const dir = makeDir();
    seedFlipped(dir);
    mkdirSync(join(dir, REGISTRY_BACKUPS_DIR));
    const copy = join(dir, REGISTRY_BACKUPS_DIR, "registry-2026-12-08.db");
    const db = new DatabaseSync(registryDbPath(dir));
    db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    db.close();
    older(dir);
    start(dir, null);
    asideFaults.afterRename = (from) => { if (from.endsWith("registry.db")) throw new Error("the process died here"); };
    try { expect(() => applyRegistryRecovery(dir, "restore-copy")).toThrow(/died here/); } finally { asideFaults.afterRename = null; }
    rmSync(copy);
    expect(start(dir, null), "the started choice cannot be finished").toBe(REGISTRY_RETRY_EXIT_CODE);
    const stuck = readRegistryStop(dir)!;
    expect([stuck.applying?.choice, stuck.choices[0]]).toEqual(["restore-copy", "put-back"]);
    expect(start(dir, `keep-rows:${stuck.id}`), "any other press waits behind the started choice").toBe(REGISTRY_RETRY_EXIT_CODE);
    expect(existsSync(registryDbPath(dir))).toBe(false);
    // "Undo my last choice here": the database is back, and the start asks the original question again.
    expect(start(dir, `put-back:${stuck.id}`)).toBe(REGISTRY_STOP_EXIT_CODE);
    expect(lines.join("\n")).toMatch(/\[registry-recovery\] put-back: Put back \d+ files?/);
    expect(existsSync(registryDbPath(dir))).toBe(true);
    expect(readRegistryStop(dir)).toMatchObject({ reason: "newer_generation", choices: ["keep-rows"] });
    expect(titles(start(dir, `keep-rows:${readRegistryStop(dir)!.id}`))).toEqual(["Hello", "Second"]);
  });
});
