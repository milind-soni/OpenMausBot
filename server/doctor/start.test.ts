import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import { dataFolder, NOW, UUID } from "../testing/doctor-folders.ts";
import { dataDoctorOutcome } from "./command.ts";
import { runDoctor } from "./run.ts";
import { quickCheck, type Verdict } from "./checks/messages-db.ts";
import { DOCTOR_STATE_FILE, doctorAtStart, doctorSummary } from "./start.ts";
import type { DoctorCheck } from "./types.ts";

const stray = (data: string) => {
  // A server's folder as ensureDirs() leaves it, so the only finding is the temp file.
  for (const name of ["events", "native"]) mkdirSync(join(data, name), { recursive: true });
  const name = `config.json.31337.${UUID}.tmp`;
  writeFileSync(join(data, name), "{}");
  return join(data, name);
};

describe("the doctor at start", () => {
  it("runs on the first start of a version, fixes, logs a line each, records the version, and keeps a summary", () => {
    const data = dataFolder();
    const temp = stray(data);
    const lines: string[] = [];
    const summary = doctorAtStart(data, "1.2.3", { now: () => NOW, pidAlive: () => false, log: (line) => lines.push(line) });
    expect(existsSync(temp)).toBe(false);
    expect(summary).toMatchObject({ version: "1.2.3", fixed: ["temp-files"], problems: [], thisStart: true });
    expect(doctorSummary()).toEqual(summary);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[doctor\] temp-files: 1 temp file .* Fixed: Moved 1 into the backup\.$/);
    expect(lines.at(-1)).toMatch(/^\[doctor\] first start of 1\.2\.3: 11 checks, 1 fixed, 0 need a person; what was changed was copied to .*doctor-backups/);
    expect(JSON.parse(readFileSync(join(data, DOCTOR_STATE_FILE), "utf8"))).toMatchObject({ version: "1.2.3" });
    // The summary names checks and counts, never a path.
    expect(JSON.stringify(summary)).not.toContain(data);
  });

  it("does not run again for the same version, and runs for the next one", () => {
    const data = dataFolder();
    doctorAtStart(data, "1.2.3", { now: () => NOW, pidAlive: () => false, log: () => {} });
    const temp = stray(data);
    const lines: string[] = [];
    expect(doctorAtStart(data, "1.2.3", { now: () => NOW, pidAlive: () => false, log: (line) => lines.push(line) })).toMatchObject({ thisStart: false, version: "1.2.3" });
    expect(lines).toEqual([]);
    expect(existsSync(temp)).toBe(true);
    doctorAtStart(data, "1.2.4", { now: () => NOW, pidAlive: () => false, log: (line) => lines.push(line) });
    expect(existsSync(temp)).toBe(false);
    expect(lines.at(-1)).toContain("first start of 1.2.4 (last: 1.2.3)");
  });

  it("never throws: a check that fails is a finding, and the server goes on", () => {
    const data = dataFolder();
    const broken: DoctorCheck = { id: "broken", title: "Broken", looksAt: "nothing", check() { throw new Error("boom"); } };
    const lines: string[] = [];
    const summary = doctorAtStart(data, "1.0.0", { checks: [broken], now: () => NOW, log: (line) => lines.push(line) });
    expect(summary).toMatchObject({ problems: ["broken"] });
    expect(lines[0]).toBe("[doctor] broken: The check itself failed: boom");
  });
});

describe("SQLite's check of messages.db once the server listens", () => {
  const sound = (data: string) => {
    for (const name of ["events", "native"]) mkdirSync(join(data, name), { recursive: true });
    const db = new DatabaseSync(join(data, "messages.db"));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE messages (id TEXT)");
    db.close();
  };
  const start = (data: string, more: Partial<Parameters<typeof doctorAtStart>[2]> = {}) => {
    const lines: string[] = [];
    let listen: (() => void) | null = null;
    const summary = doctorAtStart(data, "2.0.0", { now: () => NOW, pidAlive: () => false, log: (line) => lines.push(line), listening: (run) => { listen = run; }, waits: { afterMs: 0, busyMs: 0 }, ...more });
    return { lines, summary, listen: () => listen!() };
  };
  const recorded = (data: string) => existsSync(join(data, DOCTOR_STATE_FILE));

  it("reports a damaged file after listening as it did before, and records the version only then", async () => {
    const data = dataFolder();
    for (const name of ["events", "native"]) mkdirSync(join(data, name), { recursive: true });
    writeFileSync(join(data, "messages.db"), Buffer.alloc(8192, 7));
    const look = vi.fn(async (file: string, timeout: number) => quickCheck(file, timeout));
    const { lines, summary, listen } = start(data, { quickCheck: look });
    expect(summary).toMatchObject({ problems: [], thisStart: true, checked: 11 });
    expect(look).not.toHaveBeenCalled();
    expect(lines.some((line) => line.includes("first start of"))).toBe(false);
    expect(recorded(data)).toBe(false);
    listen();
    await vi.waitFor(() => expect(recorded(data)).toBe(true));
    expect(look).toHaveBeenCalledTimes(1);
    expect(doctorSummary()).toMatchObject({ problems: ["messages-db"], thisStart: true, checked: 11 });
    expect(lines.at(-2)).toMatch(/^\[doctor\] messages-db: SQLite finds the database damaged: .* The doctor does not rewrite it\.$/);
    expect(lines.at(-1)).toMatch(/first start of 2\.0\.0: 11 checks, \d+ fixed, 1 need a person[;.]/);
    expect(JSON.parse(readFileSync(join(data, DOCTOR_STATE_FILE), "utf8")).summary).toMatchObject({ problems: ["messages-db"] });
  });

  it.each([["sound", sound], ["damaged", (data: string) => { sound(data); writeFileSync(join(data, "messages.db"), Buffer.alloc(8192, 7)); }]])("gives the same summary as a check at start for a %s file", async (_kind, make) => {
    const atStart = dataFolder(), afterListen = dataFolder();
    make(atStart); make(afterListen);
    const before = doctorAtStart(atStart, "2.0.0", { now: () => NOW, pidAlive: () => false, log: () => {} });
    const { listen } = start(afterListen);
    listen();
    await vi.waitFor(() => expect(recorded(afterListen)).toBe(true));
    expect(doctorSummary()).toEqual(before);
  });

  it("tries a file held by another connection again before reporting it", async () => {
    const data = dataFolder();
    sound(data);
    const answers: Verdict[] = [{ kind: "unchecked", reason: "database is locked", busy: true }, { kind: "unchecked", reason: "database is locked", busy: true }, { kind: "ok" }];
    const look = vi.fn(async () => answers.shift()!);
    const { listen } = start(data, { quickCheck: look });
    listen();
    await vi.waitFor(() => expect(recorded(data)).toBe(true));
    expect(look).toHaveBeenCalledTimes(3);
    expect(doctorSummary()).toMatchObject({ problems: [] });
  });

  it("records nothing for a server that never listens, so the next start runs it again", () => {
    const data = dataFolder();
    sound(data);
    start(data);
    expect(recorded(data)).toBe(false);
    expect(start(data).summary).toMatchObject({ thisStart: true });
  });
});

describe("doctor-backups", () => {
  it("keeps the newest ten runs' copies", () => {
    const data = dataFolder();
    for (let n = 0; n < 12; n += 1) {
      stray(data);
      runDoctor({ dataDir: data, version: "1.0.0", mode: "start", fix: true, now: () => NOW + n * 1000, pidAlive: () => false });
    }
    const runs = readdirSync(join(data, "doctor-backups")).sort();
    expect(runs).toHaveLength(10);
    expect(runs[0]).toBe("2026-11-17T09-30-02Z");
  });
});

describe("openmausbot doctor --data", () => {
  it("reports without changing anything, and says --fix repairs it; exit 8 while a problem is left", () => {
    const data = dataFolder();
    const temp = stray(data);
    const outcome = dataDoctorOutcome(runDoctor({ dataDir: data, version: "1.0.0", mode: "command", fix: false, now: () => NOW, pidAlive: () => false }));
    expect(outcome.exitCode).toBe(8);
    expect(existsSync(temp)).toBe(true);
    expect(outcome.human).toContain("        openmausbot doctor --data --fix repairs it");
    expect(outcome.result).toMatchObject({ ok: false, counts: { problems: expect.any(Number), fixed: 0 } });
  });

  it("with --fix takes the lease for its run, repairs, and exits 0 when all is fine", () => {
    const data = dataFolder();
    const temp = stray(data);
    const report = runDoctor({ dataDir: data, version: "1.0.0", mode: "command", fix: true, now: () => NOW, pidAlive: () => false });
    const outcome = dataDoctorOutcome(report);
    expect(report.checks.filter((result) => result.status !== "ok" && result.status !== "fixed")).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.human.at(-1)).toMatch(/^All fine now: \d+ fixed\.$/);
    expect(existsSync(temp)).toBe(false);
    // The lease was let go.
    expect(existsSync(join(data, "openmausbot-server.lease"))).toBe(false);
  });
});
