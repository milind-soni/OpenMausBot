import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { writeFileAtomic } from "../atomic.ts";
import { createRunStore, DEFAULT_LEASE_TTL_MS, publishIfAbsent } from "./run-lease.ts";
import { createRunStates } from "./run-state.ts";
import type { RunState } from "./runner.ts";
import { createSkillBurgerRuns } from "./runs.ts";
import { createScriptRuns } from "./script/state.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function crossMountOps() {
  return {
    link(from: string, to: string) {
      if (dirname(from) !== dirname(to)) throw errno("EXDEV");
      linkSync(from, to);
    },
    rename(from: string, to: string) {
      if (dirname(from) !== dirname(to)) throw errno("EXDEV");
      renameSync(from, to);
    },
  };
}

function sampleState(id: string, at: number, step = "s2"): RunState {
  return {
    id,
    name: "files-new-support-email",
    botId: "bot-1",
    threadId: "t1",
    sha256: "x",
    workflow: { version: 1, summary: "Files new support email", args: {}, steps: [] },
    args: {},
    results: {},
    waiting: { step, type: "ai_step" },
    createdAt: at,
  };
}

describe("publishIfAbsent", () => {
  it("stages and publishes atomically across mounts when target is absent", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "payload-bytes", { mode: 0o600 });

    expect(publishIfAbsent(source, target, crossMountOps())).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("payload-bytes");
    if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual(["target.json"]);
  });

  it("preserves an existing target and removes source on cross-mount EXDEV", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "stale-bytes", { mode: 0o600 });
    writeFileSync(target, "winner-bytes", { mode: 0o600 });

    expect(publishIfAbsent(source, target, crossMountOps())).toBe(false);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("winner-bytes");
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual(["target.json"]);
  });

  it("does not clobber a target created concurrently during cross-mount staging", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "loser-bytes", { mode: 0o600 });

    const published = publishIfAbsent(source, target, {
      link(from, to) {
        if (dirname(from) !== dirname(to)) throw errno("EXDEV");
        writeFileSync(to, "concurrent-winner", { mode: 0o600 });
        linkSync(from, to);
      },
      rename: crossMountOps().rename,
    });

    expect(published).toBe(false);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("concurrent-winner");
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual(["target.json"]);
  });

  it.each(["ENOTSUP", "EOPNOTSUPP", "EXDEV"])("publishes exclusively when target mount refuses staged links with %s", (secondCode) => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "no-link-dst", { mode: 0o600 });

    const published = publishIfAbsent(source, target, {
      link(from, to) {
        throw errno(dirname(from) !== dirname(to) ? "EXDEV" : secondCode);
      },
      rename: crossMountOps().rename,
    });

    expect(published).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("no-link-dst");
    if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual(["target.json"]);
  });

  it.each(["ENOTSUP", "EOPNOTSUPP", "EXDEV"])("never overwrites a concurrent winner when staged link fails with %s", (secondCode) => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "stale-bytes", { mode: 0o600 });

    const published = publishIfAbsent(source, target, {
      link(from, to) {
        if (dirname(from) !== dirname(to)) throw errno("EXDEV");
        writeFileSync(to, "concurrent-newer-state", { mode: 0o600 });
        throw errno(secondCode);
      },
      rename: crossMountOps().rename,
    });

    expect(published).toBe(false);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("concurrent-newer-state");
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual(["target.json"]);
  });

  it("never overwrites a concurrent winner on same-filesystem no-link fallback", () => {
    const dir = makeDir("burger-nolink-");
    const source = join(dir, "source.lease");
    const target = join(dir, "target.json");
    writeFileSync(source, "stale-bytes", { mode: 0o600 });

    const published = publishIfAbsent(source, target, {
      link() {
        throw errno("ENOTSUP");
      },
      rename(from, to) {
        renameSync(from, to);
        writeFileSync(target, "same-fs-winner", { mode: 0o600 });
      },
    });

    expect(published).toBe(false);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("same-fs-winner");
    expect(readdirSync(dir)).toEqual(["target.json"]);
  });

  it.each(["write", "fsync"] as const)("does not delete a concurrent replacement or restore stale source when exclusive target %s fails with EIO", (phase) => {
    // Windows rejects rename over an open handle (EPERM), so an open wx target cannot be superseded before close.
    if (process.platform === "win32") return;
    const dir = makeDir(`burger-eio-${phase}-`);
    const source = join(dir, "source.lease");
    const target = join(dir, "target.json");
    writeFileSync(source, "stale-bytes", { mode: 0o600 });

    const published = publishIfAbsent(source, target, {
      link() {
        throw errno("ENOTSUP");
      },
      write(fd, data, path) {
        if (path === target && phase === "write") {
          writeFileAtomic(target, "newer-winner", { mode: 0o600 });
          throw errno("EIO");
        }
        writeFileSync(fd, data);
      },
      fsync(fd, path) {
        if (path === target && phase === "fsync") {
          writeFileAtomic(target, "newer-winner", { mode: 0o600 });
          throw errno("EIO");
        }
        fsyncSync(fd);
      },
    });

    expect(published).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("newer-winner");
    expect(existsSync(source)).toBe(false);
    expect(readdirSync(dir)).toEqual(["target.json"]);
  });

  it("removes its own partial target and restores source when exclusive target write fails without a concurrent replacement", () => {
    const dir = makeDir("burger-eio-uncontested-");
    const source = join(dir, "source.lease");
    const target = join(dir, "target.json");
    writeFileSync(source, "must-survive", { mode: 0o600 });

    expect(() => publishIfAbsent(source, target, {
      link() {
        throw errno("ENOTSUP");
      },
      write(fd, data, path) {
        if (path === target) {
          writeFileSync(fd, "partial");
          throw errno("EIO");
        }
        writeFileSync(fd, data);
      },
    })).toThrow("EIO");

    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("must-survive");
    expect(readdirSync(dir)).toEqual(["source.lease"]);
  });

  it("stages across mounts when source refuses links with EPERM and target mount supports links", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "eperm-then-stage", { mode: 0o600 });

    const published = publishIfAbsent(source, target, {
      link(from, to) {
        if (dirname(from) !== dirname(to)) throw errno("EPERM");
        linkSync(from, to);
      },
      rename: crossMountOps().rename,
    });

    expect(published).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("eperm-then-stage");
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual(["target.json"]);
  });

  it("keeps source intact and removes staged temp on unexpected cross-mount failure", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "must-survive", { mode: 0o600 });

    expect(() => publishIfAbsent(source, target, {
      link(from, to) {
        throw errno(dirname(from) !== dirname(to) ? "EXDEV" : "EIO");
      },
      rename: crossMountOps().rename,
    })).toThrow("EIO");

    expect(readFileSync(source, "utf8")).toBe("must-survive");
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(sourceDir)).toEqual(["source.lease"]);
    expect(readdirSync(targetDir)).toEqual([]);
  });

  it("preserves an existing or late dangling symlink without overwriting it", () => {
    if (process.platform === "win32") return;
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const missingDest = join(targetDir, "missing-dest");

    const sourceA = join(sourceDir, "source-a.lease");
    const targetA = join(targetDir, "target-a.json");
    writeFileSync(sourceA, "new-data", { mode: 0o600 });
    symlinkSync(missingDest, targetA);

    expect(publishIfAbsent(sourceA, targetA, crossMountOps())).toBe(false);
    expect(existsSync(sourceA)).toBe(false);
    expect(lstatSync(targetA).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetA)).toBe(missingDest);

    const sourceB = join(sourceDir, "source-b.lease");
    const targetB = join(targetDir, "target-b.json");
    writeFileSync(sourceB, "late-data", { mode: 0o600 });

    const publishedLate = publishIfAbsent(sourceB, targetB, {
      link(from, to) {
        if (dirname(from) !== dirname(to)) throw errno("EXDEV");
        symlinkSync(missingDest, to);
        throw errno("ENOTSUP");
      },
      rename: crossMountOps().rename,
    });

    expect(publishedLate).toBe(false);
    expect(existsSync(sourceB)).toBe(false);
    expect(lstatSync(targetB).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetB)).toBe(missingDest);
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir).sort()).toEqual(["target-a.json", "target-b.json"]);
  });

  it.each(["EXDEV", "ENOTSUP"] as const)("fences publication against lease TTL expiry on %s so a pause is never taken twice", (code) => {
    const dir = makeDir(`burger-ttl-fence-${code}-`);
    const id = randomUUID();
    const start = Date.now();
    let clock = start;
    const saved = sampleState(id, start);
    const stalePath = join(dir, `${id}.lease.0.p.101.dead.1.aaaa`);
    const target = join(dir, `${id}.json`);
    writeFileSync(stalePath, JSON.stringify(saved), { mode: 0o600 });

    let workerBTook: RunState | null = null;
    const published = publishIfAbsent(stalePath, target, {
      link(from, to) {
        if (from === stalePath) throw errno(code);
        clock += DEFAULT_LEASE_TTL_MS + 1;
        const workerB = createRunStates(dir, () => clock, { pid: 102, isAlive: (pid) => pid === process.pid });
        workerBTook = workerB.take(id, saved.botId);
        linkSync(from, to);
      },
      write(fd, data, path) {
        if (path === target) {
          clock += DEFAULT_LEASE_TTL_MS + 1;
          const workerB = createRunStates(dir, () => clock, { pid: 102, isAlive: (pid) => pid === process.pid });
          workerBTook = workerB.take(id, saved.botId);
        }
        writeFileSync(fd, data);
      },
    });

    expect(published).toBe(true);
    expect(workerBTook).toBeNull();
    const consumer = createRunStates(dir, () => clock);
    expect(consumer.take(id, saved.botId)).toEqual(saved);
    expect(consumer.take(id, saved.botId)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("returns false on EXDEV handover if a restarted peer already stole and consumed the lease", () => {
    const dir = makeDir("burger-handover-stolen-");
    const id = randomUUID();
    const at = Date.now();
    const saved = sampleState(id, at);
    const stalePath = join(dir, `${id}.lease.0.p.101.dead.1.aaaa`);
    const target = join(dir, `${id}.json`);
    writeFileSync(stalePath, JSON.stringify(saved), { mode: 0o600 });

    let workerBTook: RunState | null = null;
    const published = publishIfAbsent(stalePath, target, {
      link(from, to) {
        if (from === stalePath) throw errno("EXDEV");
        const restartedPeer = createRunStates(dir, () => at, { ownerId: "feed" });
        workerBTook = restartedPeer.take(id, saved.botId);
        linkSync(from, to);
      },
    });

    expect(workerBTook).toEqual(saved);
    expect(published).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("returns false when a concurrent worker consumes the source before exclusive claim", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "source.lease");
    const target = join(targetDir, "target.json");
    writeFileSync(source, "once-only", { mode: 0o600 });

    let consumedByOther = false;
    const published = publishIfAbsent(source, target, {
      link(from, to) {
        if (from === source) {
          if (!consumedByOther) {
            consumedByOther = true;
            expect(publishIfAbsent(source, target, crossMountOps())).toBe(true);
            rmSync(target);
          }
          throw errno("EXDEV");
        }
        linkSync(from, to);
      },
      rename: crossMountOps().rename,
    });

    expect(published).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(sourceDir)).toEqual([]);
    expect(readdirSync(targetDir)).toEqual([]);
  });

  it("returns false and leaves target absent when cross-mount source is missing", () => {
    const sourceDir = makeDir("burger-exdev-src-");
    const targetDir = makeDir("burger-exdev-dst-");
    const source = join(sourceDir, "gone.lease");
    const target = join(targetDir, "target.json");

    expect(publishIfAbsent(source, target, crossMountOps())).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(targetDir)).toEqual([]);
  });

  it.each(["", "{\"id\":"])("recovers the valid stale lease instead of deleting it when target is a torn partial write (%j)", (partial) => {
    const dir = makeDir("burger-torn-target-");
    const id = randomUUID();
    const at = Date.now();
    const saved = sampleState(id, at);
    writeFileSync(join(dir, `${id}.json`), partial, { mode: 0o600 });
    writeFileSync(join(dir, `${id}.lease.0.w.101.dead.0.aaaa`), JSON.stringify(saved), { mode: 0o600 });

    const restarted = createRunStates(dir, () => at, { pid: 202, isAlive: () => false });
    expect(restarted.take(id, saved.botId)).toEqual(saved);
    expect(restarted.take(id, saved.botId)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(["checkpoint", "saveNext"] as const)("fences recovery during a slow %s write", operation => {
    const dir = makeDir("burger-running-writer-");
    const id = randomUUID();
    let at = Date.now();
    const first = createRunStates(dir, () => at);
    const second = createRunStates(dir, () => at, { pid: 200, isAlive: () => true });
    const saved = sampleState(id, at);
    const lease = first.saveClaimed(saved);
    const updated = { ...saved, name: "after-write" };
    let raced = false;
    lease[operation]({ ...updated, toJSON() {
      raced = true;
      at += DEFAULT_LEASE_TTL_MS + 1;
      expect(second.take(id, saved.botId)).toBeNull();
      return updated;
    } } as RunState);
    expect(raced).toBe(true);
    lease.release();
    expect(second.take(id, saved.botId)?.name).toBe("after-write");
    expect(second.take(id, saved.botId)).toBeNull();
  });

  it("restores the original stale lease when recovery fails with a transient error", () => {
    const dir = makeDir("burger-transient-read-");
    const id = randomUUID();
    const at = Date.now();
    const saved = sampleState(id, at);
    const stalePath = join(dir, `${id}.lease.0.p.101.dead.1.aaaa`);
    writeFileSync(stalePath, JSON.stringify(saved), { mode: 0o600 });

    let calls = 0;
    const store = createRunStates(dir, () => {
      calls += 1;
      if (calls === 2) throw errno("EIO");
      return at;
    }, { pid: 202, isAlive: () => false });

    expect(() => store.recover()).toThrow("EIO");
    expect(existsSync(stalePath)).toBe(true);
    expect(store.recover()).toBe(1);
    expect(store.take(id, saved.botId)).toEqual(saved);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("isolates a persistently unreadable run during recover, sweep, saveNext, and waiting while still failing direct claim", () => {
    const dir = makeDir("burger-unreadable-isolate-");
    const badLeaseId = "00000000-0000-4000-8000-000000000001";
    const badSavedId = "00000000-0000-4000-8000-000000000002";
    const goodId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const addedId = "ffffffff-ffff-4fff-8fff-fffffffffffe";
    const at = Date.now();
    const good = sampleState(goodId, at, "good");
    const added = sampleState(addedId, at, "added");
    const badLeasePath = join(dir, `${badLeaseId}.lease.0.p.101.dead.1.aaaa`);
    const badSavedPath = join(dir, `${badSavedId}.json`);
    writeFileSync(badLeasePath, JSON.stringify(sampleState(badLeaseId, at, "bad-lease")), { mode: 0o600 });
    writeFileSync(badSavedPath, JSON.stringify(sampleState(badSavedId, at, "bad-saved")), { mode: 0o600 });
    writeFileSync(join(dir, `${goodId}.lease.0.p.101.dead.1.bbbb`), JSON.stringify(good), { mode: 0o600 });

    const store = createRunStore<RunState>(dir, () => at, { pid: 202, isAlive: () => false }, {
      extension: "json",
      encode: (state) => JSON.stringify(state),
      decode(bytes) {
        const parsed = JSON.parse(bytes.toString("utf8")) as RunState;
        if (parsed.id === badLeaseId || parsed.id === badSavedId) throw errno("EIO");
        return parsed;
      },
      minTtl: 60_000,
      ttl: () => 60_000,
    });

    expect(() => store.recover()).toThrow("EIO");
    expect(existsSync(badLeasePath)).toBe(true);
    expect(existsSync(join(dir, `${goodId}.json`))).toBe(true);

    expect(() => store.save(added)).not.toThrow();
    const lease = store.claim(addedId, added.botId)!;
    expect(() => lease.saveNext({ ...added, name: "added-next" })).not.toThrow();
    expect([...store.waiting()].map((one) => one.id).sort()).toEqual([addedId, goodId]);
    expect(() => store.claim(badLeaseId, "bot-1")).toThrow("EIO");
    expect(() => store.claim(badSavedId, "bot-1")).toThrow("EIO");
  });

  it("does not abort startup or block waitingIn when one stale lease is unreadable (EACCES)", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const dataDir = makeDir("burger-startup-eacces-");
    const runsDir = join(dataDir, "skill-burger-runs");
    const scriptsDir = join(dataDir, "skill-burger-scripts");
    mkdirSync(runsDir, { recursive: true });
    mkdirSync(scriptsDir, { recursive: true });

    const at = Date.now();
    const badLeaseId = "00000000-0000-4000-8000-000000000010";
    const goodRunId = "ffffffff-ffff-4fff-8fff-000000000011";
    const goodScriptId = "ffffffff-ffff-4fff-8fff-000000000012";
    const badLeasePath = join(runsDir, `${badLeaseId}.lease.0.p.101.dead.1.aaaa`);
    writeFileSync(badLeasePath, JSON.stringify(sampleState(badLeaseId, at, "bad")), { mode: 0o600 });

    const goodWaiting: RunState = {
      ...sampleState(goodRunId, at, "healthy"),
      waiting: { step: "s1", type: "teammates" },
      delegation: { step: "s1", round: 1, who: { p1: { id: "b2", name: "Peer" } }, requests: [{ part: "p1", botId: "b2", name: "Peer", requestId: "req-1" }], replies: {} },
    };
    writeFileSync(join(runsDir, `${goodRunId}.lease.0.p.101.dead.1.bbbb`), JSON.stringify(goodWaiting), { mode: 0o600 });

    const scriptSeed = createScriptRuns(scriptsDir, () => at);
    scriptSeed.save({ id: goodScriptId, name: "s", botId: "bot-1", threadId: "t1", source: "return 1", args: {}, waiting: [], journal: {}, snapshot: "", createdAt: at });
    renameSync(join(scriptsDir, `${goodScriptId}.run`), join(scriptsDir, `${goodScriptId}.lease.0.p.101.dead.1.cccc`));

    chmodSync(badLeasePath, 0);
    try {
      const runs = createSkillBurgerRuns({ dataDir });
      expect(runs.waitingNote("t1", ["req-1"])).toContain(goodRunId);
      expect(existsSync(join(scriptsDir, `${goodScriptId}.run`))).toBe(true);
      const states = createRunStates(runsDir, () => at);
      const extra = sampleState(randomUUID(), at, "extra");
      expect(() => states.save(extra)).not.toThrow();
      expect(states.waitingIn("t1", ["req-1"])?.id).toBe(goodRunId);
      expect(() => states.claim(badLeaseId, "bot-1")).toThrow(/EACCES/);
    } finally {
      chmodSync(badLeasePath, 0o600);
    }
  });

  it("skips script lease recovery when seal-key recovery fails so stale sealed leases are never deleted", () => {
    const dir = makeDir("burger-seal-key-eio-");
    const id = randomUUID();
    const at = Date.now();
    const saved = { id, name: "s", botId: "bot-1", threadId: "t1", source: "return 1", args: {}, waiting: [], journal: {}, snapshot: "", createdAt: at };
    const seed = createScriptRuns(dir, () => at);
    seed.save(saved);
    const staleLease = join(dir, `${id}.lease.0.p.101.dead.1.aaaa`);
    renameSync(join(dir, `${id}.run`), staleLease);
    renameSync(join(dir, "seal.key"), join(dir, `seal.key.101.${randomUUID()}.tmp`));

    let failSealProbe = true;
    let probes = 0;
    const store = createScriptRuns(dir, () => at, {
      pid: 202,
      isAlive() {
        probes += 1;
        if (failSealProbe && probes % 2 === 0) throw errno("EIO");
        return false;
      },
    });

    expect(() => store.recover()).toThrow("EIO");
    expect(existsSync(staleLease)).toBe(true);
    expect([...store.waiting()]).toEqual([]);
    expect(existsSync(staleLease)).toBe(true);
    expect(() => store.has(id)).toThrow("EIO");
    expect(existsSync(staleLease)).toBe(true);
    expect(() => store.claim(id, "bot-1")).toThrow("EIO");
    expect(existsSync(staleLease)).toBe(true);

    failSealProbe = false;
    const lease = store.claim(id, "bot-1");
    expect(lease?.state).toEqual(saved);
    lease?.commit();
    expect(store.has(id)).toBe(false);
  });

  it("cleans dead-writer staging temps in both run stores while preserving live and unrelated files", () => {
    const jsonDir = makeDir("burger-clean-json-");
    const runDir = makeDir("burger-clean-run-");
    const idA = randomUUID();
    const idB = randomUUID();
    const deadPid = 101;
    const livePid = 202;
    const storePid = 303;
    const isAlive = (pid: number) => pid === livePid;

    const deadJsonTemp = `${idA}.json.${deadPid}.${randomUUID()}.tmp`;
    const deadLeaseTemp = `${idA}.lease.0.p.101.aa.1.bb.${deadPid}.${randomUUID()}.tmp`;
    const oldSamePidTemp = `${idA}.json.${storePid}.${randomUUID()}.tmp`;
    const liveJsonTemp = `${idA}.json.${livePid}.${randomUUID()}.tmp`;
    const unrelatedTemp = `history.json.${deadPid}.${randomUUID()}.tmp`;
    for (const name of [deadJsonTemp, deadLeaseTemp, oldSamePidTemp, liveJsonTemp, unrelatedTemp]) {
      writeFileSync(join(jsonDir, name), "tmp", { mode: 0o600 });
    }
    const oldTime = new Date(Date.now() - 60 * 60_000);
    utimesSync(join(jsonDir, oldSamePidTemp), oldTime, oldTime);

    const jsonStore = createRunStates(jsonDir, Date.now, { pid: storePid, isAlive });
    expect(jsonStore.recover()).toBe(0);
    expect(readdirSync(jsonDir).sort()).toEqual([liveJsonTemp, unrelatedTemp].sort());

    const deadRunTemp = `${idB}.run.${deadPid}.${randomUUID()}.tmp`;
    const deadSealTemp = `seal.key.${deadPid}.${randomUUID()}.tmp`;
    const liveSealTemp = `seal.key.${livePid}.${randomUUID()}.tmp`;
    for (const name of [deadRunTemp, deadSealTemp, liveSealTemp]) {
      writeFileSync(join(runDir, name), "tmp", { mode: 0o600 });
    }

    const scriptStore = createScriptRuns(runDir, Date.now, { pid: storePid, isAlive });
    expect(scriptStore.recover()).toBe(0);
    expect(readdirSync(runDir)).toEqual([liveSealTemp]);
  });

  it("recovers the claimed lease and removes orphaned staging temps after hard crashes during staging or exclusive target writes", () => {
    const runLeaseUrl = new URL("./run-lease.ts", import.meta.url).href;

    const dirA = makeDir("burger-crash-stage-");
    const idA = randomUUID();
    const at = Date.now();
    const savedA = sampleState(idA, at, "stage");
    const staleA = join(dirA, `${idA}.lease.0.p.101.dead.1.aaaa`);
    const targetA = join(dirA, `${idA}.json`);
    writeFileSync(staleA, JSON.stringify(savedA), { mode: 0o600 });

    const childA = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "-e",
        `import { writeFileSync } from "node:fs";
        import { publishIfAbsent } from ${JSON.stringify(runLeaseUrl)};
        publishIfAbsent(${JSON.stringify(staleA)}, ${JSON.stringify(targetA)}, {
          link() { throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); },
          write(fd) { writeFileSync(fd, "{\\"id\\":"); process.exit(42); },
        });`,
      ],
      { encoding: "utf8" },
    );

    expect(childA.status).toBe(42);
    expect(readdirSync(dirA).some((name) => name.endsWith(".tmp"))).toBe(true);
    const restartedA = createRunStates(dirA, () => at);
    expect(restartedA.recover()).toBe(1);
    expect(restartedA.take(idA, savedA.botId)).toEqual(savedA);
    expect(readdirSync(dirA)).toEqual([]);

    const dirB = makeDir("burger-crash-partial-");
    const idB = randomUUID();
    const savedB = sampleState(idB, at, "partial");
    const staleB = join(dirB, `${idB}.lease.0.p.101.dead.1.bbbb`);
    const targetB = join(dirB, `${idB}.json`);
    writeFileSync(staleB, JSON.stringify(savedB), { mode: 0o600 });

    const childB = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "-e",
        `import { writeFileSync } from "node:fs";
        import { publishIfAbsent } from ${JSON.stringify(runLeaseUrl)};
        publishIfAbsent(${JSON.stringify(staleB)}, ${JSON.stringify(targetB)}, {
          link() { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }); },
          write(fd) { writeFileSync(fd, "{\\"id\\":"); process.exit(43); },
        });`,
      ],
      { encoding: "utf8" },
    );

    expect(childB.status).toBe(43);
    expect(readFileSync(targetB, "utf8")).toBe("{\"id\":");
    const restartedB = createRunStates(dirB, () => at);
    expect(restartedB.take(idB, savedB.botId)).toEqual(savedB);
    expect(readdirSync(dirB)).toEqual([]);
  });

  it("recovers a torn no-link seal.key crash without bricking script runs", () => {
    const runLeaseUrl = new URL("./run-lease.ts", import.meta.url).href;
    const dir = makeDir("burger-seal-key-crash-");
    const keyPath = join(dir, "seal.key");
    const tempKey = `${keyPath}.${process.pid}.${randomUUID()}.tmp`;
    const fullKey = Buffer.alloc(32, 0xab);
    writeFileSync(tempKey, fullKey, { mode: 0o600 });

    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "-e",
        `import { writeFileSync } from "node:fs";
        import { publishIfAbsent } from ${JSON.stringify(runLeaseUrl)};
        publishIfAbsent(${JSON.stringify(tempKey)}, ${JSON.stringify(keyPath)}, {
          link() { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }); },
          write(fd) { writeFileSync(fd, Buffer.alloc(6, 0xab)); process.exit(44); },
        });`,
      ],
      { encoding: "utf8" },
    );

    expect(child.status).toBe(44);
    expect(readFileSync(keyPath).length).toBe(6);
    expect(readdirSync(dir).some((name) => name.startsWith("seal.key.") && name.endsWith(".tmp"))).toBe(true);

    const at = Date.now();
    const runs = createScriptRuns(dir, () => at);
    expect(runs.recover()).toBe(0);
    expect(readFileSync(keyPath)).toEqual(fullKey);
    expect(readdirSync(dir)).toEqual(["seal.key"]);

    const id = randomUUID();
    const lease = runs.saveClaimed({
      id,
      name: "demo-script",
      botId: "bot-1",
      threadId: "t1",
      source: "return 1;",
      args: {},
      waiting: [],
      journal: {},
      snapshot: "",
      createdAt: at,
    });
    lease.release();
    expect(runs.take(id, "bot-1")?.id).toBe(id);
    expect(readdirSync(dir)).toEqual(["seal.key"]);
  });

  it("repairs a torn seal.key on direct saveClaimed without a dead temp and preserves a valid 32-byte key", () => {
    const dirA = makeDir("burger-seal-key-torn-");
    const keyA = join(dirA, "seal.key");
    writeFileSync(keyA, Buffer.alloc(6, 0xcd), { mode: 0o600 });

    const at = Date.now();
    const runsA = createScriptRuns(dirA, () => at);
    const idA = randomUUID();
    const leaseA = runsA.saveClaimed({
      id: idA,
      name: "demo-script",
      botId: "bot-1",
      threadId: "t1",
      source: "return 1;",
      args: {},
      waiting: [],
      journal: {},
      snapshot: "",
      createdAt: at,
    });
    leaseA.release();
    expect(readFileSync(keyA).length).toBe(32);
    expect(runsA.take(idA, "bot-1")?.id).toBe(idA);

    const dirB = makeDir("burger-seal-key-valid-");
    const keyB = join(dirB, "seal.key");
    const keeper = Buffer.alloc(32, 0x11);
    writeFileSync(keyB, keeper, { mode: 0o600 });
    writeFileSync(join(dirB, `seal.key.101.${randomUUID()}.tmp`), Buffer.alloc(32, 0x22), { mode: 0o600 });

    const runsB = createScriptRuns(dirB, () => at, { pid: 202, isAlive: () => false });
    expect(runsB.recover()).toBe(0);
    expect(readFileSync(keyB)).toEqual(keeper);
    expect(readdirSync(dirB)).toEqual(["seal.key"]);
  });
});
