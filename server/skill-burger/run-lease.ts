import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { ATOMIC_TEMP, renameWithRetry, writeFileAtomic } from "../atomic.ts";
import { pidAlive } from "../doctor/files.ts";

const PROCESS_BOOT_ID = randomBytes(8).toString("hex");
const PROCESS_STARTED_AT = Math.floor(performance.timeOrigin);
export const DEFAULT_LEASE_TTL_MS = 20 * 60_000;
const ID = /^[0-9a-f-]{36}$/;
const UNCLAIMED_RE = /^([0-9a-f-]{36})\.(json|run)$/;
const LEASE_RE = /^([0-9a-f-]{36})\.lease\.(\d+)\.([pxw])\.(\d+)\.([0-9a-f]{1,32})\.(\d+)\.([0-9a-f]{1,32})$/;
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
const SEAL_KEY_FILE = "seal.key";
const SEAL_KEY_BYTES = 32n;

type Phase = "p" | "x";
type LeasePhase = Phase | "w";
type Paused = { id: string; botId: string; createdAt: number };
type LeaseFile = { path: string; seq: number; phase: LeasePhase; pid: number; ownerId: string; expiresAt: number };
type Files = { available: boolean; live: boolean; stale: LeaseFile[] };
type ExclusiveOutcome = "published" | "exists" | "missing";

export interface PublishOps {
  link?: (from: string, to: string) => void;
  rename?: (from: string, to: string) => void;
  write?: (fd: number, data: Buffer, path: string) => void;
  fsync?: (fd: number, path: string) => void;
}

type InternalPublishOps = PublishOps & {
  pid?: number;
  ownerId?: string;
  claimPath?: (path: string) => string;
};

export interface LeaseOptions {
  pid?: number;
  ownerId?: string;
  leaseTtlMs?: number;
  isAlive?: (pid: number) => boolean;
}

export interface RunLease<T> {
  readonly state: T;
  readonly phase: Phase;
  checkpoint(updated: T): void;
  saveNext(next: T): void;
  replaceClaimed(next: T): void;
  release(): void;
  commit(): void;
}

function phaseRank(phase: LeasePhase): number {
  return phase === "w" ? 2 : phase === "x" ? 1 : 0;
}

function isLeaseStale(meta: LeaseFile, nowMs: number, self: Required<LeaseOptions>): boolean {
  const deadOwner = meta.pid === self.pid ? meta.ownerId !== self.ownerId : !self.isAlive(meta.pid);
  return deadOwner || (meta.phase !== "w" && nowMs >= meta.expiresAt);
}

function pathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function unlinkIfSameInode(path: string, expected: { dev: bigint; ino: bigint }): void {
  if (expected.ino === 0n) return;
  const current = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (current && current.dev === expected.dev && current.ino === expected.ino) {
    rmSync(path, { force: true });
  }
}

function move(from: string, to: string, rename?: (from: string, to: string) => void): boolean {
  try {
    renameWithRetry(from, to, rename);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function readSource(path: string): { data: Buffer; mode: number | undefined } | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    return { data: readFileSync(fd), mode: process.platform === "win32" ? undefined : fstatSync(fd).mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function isSupersededFd(fd: number | null): boolean {
  if (fd === null || process.platform === "win32") return false;
  try {
    return fstatSync(fd, { bigint: true }).nlink === 0n;
  } catch {
    return false;
  }
}

function writeExclusive(
  path: string,
  data: Buffer,
  mode: number | undefined,
  ops: Pick<PublishOps, "write" | "fsync"> = {},
): ExclusiveOutcome {
  let fd: number | null = null;
  let opened = false;
  let created: { dev: bigint; ino: bigint } | null = null;
  try {
    fd = openSync(path, "wx", mode);
    opened = true;
    created = fstatSync(fd, { bigint: true });
    if (ops.write) ops.write(fd, data, path);
    else writeFileSync(fd, data);
    if (ops.fsync) ops.fsync(fd, path);
    else fsyncSync(fd);
    const superseded = isSupersededFd(fd);
    closeSync(fd);
    fd = null;
    return superseded ? "exists" : "published";
  } catch (error) {
    const superseded = isSupersededFd(fd);
    if (created && !superseded && process.platform !== "win32") unlinkIfSameInode(path, created);
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    if (created && process.platform === "win32") unlinkIfSameInode(path, created);
    if (superseded) return "exists";
    if (!opened) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return "exists";
      if (code === "ENOENT") return "missing";
    }
    throw error;
  }
}

function defaultClaimPath(path: string, pid: number, ownerId: string): string {
  const dir = dirname(path);
  const name = basename(path);
  const lease = LEASE_RE.exec(name);
  if (lease) {
    return join(dir, `${lease[1]}.lease.${lease[2]}.w.${pid}.${ownerId}.0.${randomBytes(8).toString("hex")}`);
  }
  const temp = ATOMIC_TEMP.exec(name);
  if (temp) return join(dir, `${temp[1]}.${pid}.${randomUUID()}.tmp`);
  return `${path}.${pid}.${randomUUID()}.tmp`;
}

function handoverLeasePath(sourcePath: string, targetPath: string, pid: number, ownerId: string): string | null {
  const lease = LEASE_RE.exec(basename(sourcePath));
  const target = UNCLAIMED_RE.exec(basename(targetPath));
  if (!lease || !target || lease[1] !== target[1]) return null;
  return join(dirname(targetPath), `${lease[1]}.lease.${lease[2]}.w.${pid}.${ownerId}.0.${randomBytes(8).toString("hex")}`);
}

function restoreClaimed(
  claimed: string,
  path: string,
  link: (from: string, to: string) => void,
  rename?: (from: string, to: string) => void,
): void {
  if (!pathExists(claimed)) return;
  if (dirname(claimed) === dirname(path)) {
    try {
      link(claimed, path);
      rmSync(claimed, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        rmSync(claimed, { force: true });
        return;
      }
      if (code === "ENOENT") return;
    }
  }
  try {
    const source = readSource(claimed);
    if (!source) return;
    const restored = writeExclusive(path, source.data, source.mode);
    if (restored !== "missing") {
      rmSync(claimed, { force: true });
      return;
    }
  } catch {}
  if (dirname(claimed) === dirname(path) && !pathExists(path)) {
    try { move(claimed, path, rename); } catch {}
  }
}

function publishFallback(
  path: string,
  target: string,
  stageLink: boolean,
  link: (from: string, to: string) => void,
  ops: InternalPublishOps,
): boolean {
  if (pathExists(target)) {
    rmSync(path, { force: true });
    return false;
  }
  const pid = ops.pid ?? process.pid;
  const ownerId = ops.ownerId ?? PROCESS_BOOT_ID;
  const claimed = (ops.claimPath ?? ((source) => defaultClaimPath(source, pid, ownerId)))(path);
  if (!move(path, claimed, ops.rename)) return false;
  let activeClaim = claimed;
  let stagedTemp: string | null = null;
  let source: { data: Buffer; mode: number | undefined } | null = null;
  let outcome: ExclusiveOutcome = "missing";
  try {
    source = readSource(activeClaim);
    if (!source) return false;
    if (stageLink) {
      const stagedPath = `${target}.${pid}.${randomUUID()}.tmp`;
      const stagedOutcome = writeExclusive(stagedPath, source.data, source.mode, ops);
      if (stagedOutcome === "missing") {
        outcome = "missing";
      } else if (stagedOutcome === "exists") {
        throw Object.assign(new Error("Staging file already exists"), { code: "EEXIST" });
      } else {
        stagedTemp = stagedPath;
        const handover = handoverLeasePath(activeClaim, target, pid, ownerId);
        let linkSource: string | null = stagedPath;
        if (handover) {
          if (!move(stagedPath, handover, ops.rename)) {
            linkSource = null;
          } else {
            stagedTemp = null;
            const previousClaim = activeClaim;
            activeClaim = handover;
            rmSync(previousClaim, { force: true });
            linkSource = handover;
          }
        }
        if (linkSource && pathExists(activeClaim)) {
          try {
            link(linkSource, target);
            outcome = "published";
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "EEXIST") outcome = "exists";
            else if (code === "ENOENT") outcome = "missing";
            else if (code && (NO_LINK.has(code) || code === "EXDEV")) {
              outcome = pathExists(activeClaim) ? writeExclusive(target, source.data, source.mode, ops) : "missing";
            } else {
              throw error;
            }
          }
        }
      }
    } else if (pathExists(activeClaim)) {
      outcome = writeExclusive(target, source.data, source.mode, ops);
    }
  } catch (error) {
    if (stagedTemp) rmSync(stagedTemp, { force: true });
    restoreClaimed(activeClaim, path, link, ops.rename);
    throw error;
  }
  if (stagedTemp) rmSync(stagedTemp, { force: true });
  if (outcome === "missing") {
    restoreClaimed(activeClaim, path, link, ops.rename);
    return false;
  }
  rmSync(activeClaim, { force: true });
  return outcome === "published";
}

function publishFile(path: string, target: string, ops: InternalPublishOps = {}): boolean {
  const link = ops.link ?? linkSync;
  try {
    link(path, target);
    rmSync(path, { force: true });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    if (code === "EEXIST") {
      rmSync(path, { force: true });
      return false;
    }
    if (code === "EXDEV") return publishFallback(path, target, true, link, ops);
    if (code && NO_LINK.has(code)) return publishFallback(path, target, dirname(path) !== dirname(target), link, ops);
    throw error;
  }
}

export function publishIfAbsent(path: string, target: string, ops: PublishOps = {}): boolean {
  return publishFile(path, target, ops);
}

export function recoverSealKey(
  dir: string,
  options: Pick<LeaseOptions, "pid" | "isAlive"> = {},
  ops: PublishOps = {},
  removeTornWithoutCandidate = false,
): void {
  const selfPid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? pidAlive;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const sealKeyPath = join(dir, SEAL_KEY_FILE);
  const dead: string[] = [];
  let hasLiveWriter = false;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = ATOMIC_TEMP.exec(entry.name);
    if (!match || match[1] !== SEAL_KEY_FILE) continue;
    const candidate = join(dir, entry.name);
    const pid = Number(match[2]);
    let isLive: boolean;
    if (pid === selfPid) {
      const stat = statSync(candidate, { throwIfNoEntry: false });
      isLive = Boolean(stat && stat.mtimeMs >= PROCESS_STARTED_AT);
    } else {
      isLive = isAlive(pid);
    }
    if (isLive) hasLiveWriter = true;
    else dead.push(candidate);
  }
  const keyStat = lstatSync(sealKeyPath, { throwIfNoEntry: false, bigint: true });
  if (keyStat?.isFile() && keyStat.size === SEAL_KEY_BYTES) {
    for (const temp of dead) rmSync(temp, { force: true });
    return;
  }
  if (hasLiveWriter) {
    for (const temp of dead) {
      const stat = lstatSync(temp, { throwIfNoEntry: false, bigint: true });
      if (!stat?.isFile() || stat.size !== SEAL_KEY_BYTES) rmSync(temp, { force: true });
    }
    return;
  }
  let winner: string | undefined;
  for (const temp of dead) {
    const stat = lstatSync(temp, { throwIfNoEntry: false, bigint: true });
    if (!winner && stat?.isFile() && stat.size === SEAL_KEY_BYTES) {
      winner = temp;
      continue;
    }
    rmSync(temp, { force: true });
  }
  const torn = keyStat?.isFile() && keyStat.size !== SEAL_KEY_BYTES ? { dev: keyStat.dev, ino: keyStat.ino } : null;
  if (!winner) {
    if (torn && removeTornWithoutCandidate) {
      const current = lstatSync(sealKeyPath, { throwIfNoEntry: false, bigint: true });
      if (current?.isFile() && current.dev === torn.dev && current.ino === torn.ino && current.size !== SEAL_KEY_BYTES) {
        unlinkIfSameInode(sealKeyPath, torn);
      }
    }
    return;
  }
  if (torn) {
    const current = lstatSync(sealKeyPath, { throwIfNoEntry: false, bigint: true });
    if (current?.isFile() && current.dev === torn.dev && current.ino === torn.ino && current.size !== SEAL_KEY_BYTES) {
      unlinkIfSameInode(sealKeyPath, torn);
    }
  }
  publishFile(winner, sealKeyPath, { ...ops, pid: selfPid });
}

export function createRunStore<T extends Paused>(dir: string, now: () => number, options: LeaseOptions, format: {
  extension: "json" | "run";
  encode(state: T): string | Buffer;
  decode(bytes: Buffer): T | null;
  ttl(state: T): number;
  minTtl: number;
}) {
  const self = {
    pid: options.pid ?? process.pid, ownerId: options.ownerId ?? PROCESS_BOOT_ID,
    leaseTtlMs: options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS, isAlive: options.isAlive ?? pidAlive,
  };
  if (!/^[0-9a-f]{1,32}$/.test(self.ownerId) || !Number.isSafeInteger(self.pid) || self.pid < 1 ||
    !Number.isSafeInteger(self.leaseTtlMs) || self.leaseTtlMs < 0) throw new Error("Invalid run lease options");
  const file = (id: string) => join(dir, `${id}.${format.extension}`);
  const leasePath = (id: string, seq: number, phase: LeasePhase, claimId: string = randomBytes(8).toString("hex")) =>
    join(dir, `${id}.lease.${seq}.${phase}.${self.pid}.${self.ownerId}.${phase === "w" ? 0 : now() + self.leaseTtlMs}.${claimId}`);
  const storePublishOps: InternalPublishOps = {
    pid: self.pid,
    ownerId: self.ownerId,
    claimPath: (source) => {
      const lease = LEASE_RE.exec(basename(source));
      if (lease) return leasePath(lease[1]!, Number(lease[2]), "w");
      return defaultClaimPath(source, self.pid, self.ownerId);
    },
  };
  const publish = (source: string, target: string) => publishFile(source, target, storePublishOps);
  const write = (path: string, state: T) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path, format.encode(state), { mode: 0o600 });
  };
  const read = (path: string, id: string): T | null => {
    try {
      const state = format.decode(readFileSync(path));
      return state && state.id === id && typeof state.botId === "string" && Number.isFinite(state.createdAt)
        && now() - state.createdAt <= format.ttl(state) ? state : null;
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };

  function isOwnedTemp(base: string): boolean {
    const saved = UNCLAIMED_RE.exec(base);
    if (saved) return saved[2] === format.extension;
    return LEASE_RE.test(base);
  }

  function isDeadTemp(name: string, path: string): boolean {
    const match = ATOMIC_TEMP.exec(name);
    if (!match || !isOwnedTemp(match[1]!)) return false;
    const pid = Number(match[2]);
    if (pid !== self.pid) return !self.isAlive(pid);
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      return Boolean(stat && stat.mtimeMs < PROCESS_STARTED_AT);
    } catch {
      return false;
    }
  }

  function scan(only?: string) {
    const groups = new Map<string, Files>();
    const deadTemps: string[] = [];
    const at = now();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { groups, deadTemps };
      throw error;
    }
    for (const entry of entries) {
      const { name } = entry;
      if (!entry.isFile() || (only && !name.startsWith(only))) continue;
      const saved = UNCLAIMED_RE.exec(name);
      const lease = LEASE_RE.exec(name);
      const id = saved?.[1] ?? lease?.[1];
      if (!id || (saved && saved[2] !== format.extension)) {
        const candidate = join(dir, name);
        if (isDeadTemp(name, candidate)) deadTemps.push(candidate);
        continue;
      }
      const files: Files = groups.get(id) ?? { available: false, live: false, stale: [] };
      groups.set(id, files);
      if (!lease) {
        files.available = true;
        continue;
      }
      const meta = { path: join(dir, name), seq: Number(lease[2]), phase: lease[3] as LeasePhase, pid: Number(lease[4]), ownerId: lease[5]!, expiresAt: Number(lease[6]) };
      if (isLeaseStale(meta, at, self)) files.stale.push(meta);
      else files.live = true;
    }
    return { groups, deadTemps };
  }

  function cleanDeadTemps(paths: string[]): void {
    for (const path of paths) {
      try { rmSync(path, { force: true }); } catch {}
    }
  }

  function recoverOne(id: string, files: Files): boolean {
    if (!files.stale.length) return false;
    files.stale.sort((a, b) => b.seq - a.seq || phaseRank(b.phase) - phaseRank(a.phase));
    if (files.live) {
      for (const stale of files.stale) rmSync(stale.path, { force: true });
      return false;
    }
    const targetPath = file(id);
    let brokenTarget: { dev: bigint; ino: bigint } | null = null;
    if (files.available) {
      const statBefore = lstatSync(targetPath, { throwIfNoEntry: false, bigint: true });
      if (!statBefore) {
        files.available = false;
      } else if (!statBefore.isFile() || read(targetPath, id)) {
        for (const stale of files.stale) rmSync(stale.path, { force: true });
        return false;
      } else {
        brokenTarget = { dev: statBefore.dev, ino: statBefore.ino };
      }
    }
    const winner = files.stale[0]!;
    for (const stale of files.stale) if (stale !== winner) rmSync(stale.path, { force: true });
    const claimed = leasePath(id, winner.seq, "w");
    if (!move(winner.path, claimed)) return false;
    let state: T | null;
    try {
      state = read(claimed, id);
    } catch (error) {
      restoreClaimed(claimed, winner.path, linkSync);
      throw error;
    }
    if (!state) {
      rmSync(claimed, { force: true });
      return false;
    }
    try {
      if (brokenTarget) {
        const current = lstatSync(targetPath, { throwIfNoEntry: false, bigint: true });
        if (current && current.dev === brokenTarget.dev && current.ino === brokenTarget.ino && !read(targetPath, id)) {
          unlinkIfSameInode(targetPath, brokenTarget);
        }
      }
      const published = publish(claimed, targetPath);
      files.available = published || pathExists(targetPath);
      return published;
    } catch (error) {
      restoreClaimed(claimed, winner.path, linkSync);
      throw error;
    }
  }

  function recover(scanned: { groups: Map<string, Files>; deadTemps: string[] }, throwOnError = true): number | null {
    cleanDeadTemps(scanned.deadTemps);
    if (format.extension === "run") {
      try {
        recoverSealKey(dir, self, storePublishOps);
      } catch (error) {
        if (throwOnError) throw error;
        return null;
      }
    }
    let firstError: unknown;
    let restored = 0;
    for (const [id, files] of scanned.groups) {
      try {
        if (recoverOne(id, files)) restored++;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (throwOnError && firstError !== undefined) throw firstError;
    return restored;
  }

  function filesFor(id: string) {
    const { groups, deadTemps } = scan(id);
    cleanDeadTemps(deadTemps);
    const files = groups.get(id);
    if (files) {
      if (format.extension === "run") recoverSealKey(dir, self, storePublishOps);
      recoverOne(id, files);
    }
    return files;
  }

  function* pauses() {
    let scanned: { groups: Map<string, Files>; deadTemps: string[] };
    try {
      scanned = scan();
    } catch {
      return;
    }
    if (recover(scanned, false) === null) return;
    for (const [id, files] of scanned.groups) if (files.available && !files.live) yield id;
  }

  function sweep() {
    for (const id of pauses()) {
      try {
        const path = file(id);
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat && now() - stat.mtimeMs > format.minTtl && !read(path, id)) rmSync(path, { force: true });
      } catch {}
    }
  }

  function leaseFor(id: string) {
    const claimId = randomBytes(8).toString("hex");
    const version = (seq: number, phase: Phase) => {
      const expiresAt = now() + self.leaseTtlMs;
      const path = join(dir, `${id}.lease.${seq}.${phase}.${self.pid}.${self.ownerId}.${expiresAt}.${claimId}`);
      return { seq, phase, path, expiresAt };
    };
    let current = version(0, "p");
    let active = true;
    function open(state: T): RunLease<T> {
      const ensureLive = () => {
        if (!active || now() >= current.expiresAt || !existsSync(current.path)) throw new Error("Run lease lost");
      };
      const check = (next: T) => {
        if (next.id !== id || next.botId !== state.botId) throw new Error("Run owner or id changed");
        ensureLive();
      };
      const publishOwned = (next: T, target: string) => {
        check(next);
        const writing = leasePath(id, current.seq, "w");
        if (!move(current.path, writing)) throw new Error("Run lease lost");
        try {
          write(target, next);
        } catch (error) {
          restoreClaimed(writing, current.path, linkSync);
          throw error;
        }
        rmSync(writing, { force: true });
      };
      const replace = (next: T, nextPhase: Phase) => {
        const updated = version(current.seq + 1, nextPhase);
        publishOwned(next, updated.path);
        current = updated;
        state = next;
      };
      return {
        get state() { return state; },
        get phase() { return current.phase; },
        checkpoint: (updated) => replace(updated, "x"),
        replaceClaimed: (next) => replace(next, "p"),
        saveNext(next) {
          if (!active) return;
          publishOwned(next, file(id));
          active = false;
          sweep();
        },
        release() {
          if (!active) return;
          publish(current.path, file(id));
          active = false;
        },
        commit() {
          if (!active) return;
          ensureLive();
          rmSync(current.path, { force: true });
          active = false;
        },
      };
    }
    return { path: current.path, open };
  }

  function claim(id: string, botId: string): RunLease<T> | null {
    if (!ID.test(id)) return null;
    const files = filesFor(id);
    if (!files?.available || files.live) return null;
    const preview = read(file(id), id);
    if (preview && preview.botId !== botId) return null;
    const lease = leaseFor(id);
    if (!move(file(id), lease.path)) return null;
    let state: T | null;
    try {
      state = read(lease.path, id);
    } catch (error) {
      publish(lease.path, file(id));
      throw error;
    }
    if (!state) rmSync(lease.path, { force: true });
    else if (state.botId === botId) return lease.open(state);
    else publish(lease.path, file(id));
    return null;
  }

  return {
    recover: () => recover(scan()) ?? 0,
    sweep,
    claim,
    has(id: string) {
      if (!ID.test(id)) return false;
      const files = filesFor(id);
      return Boolean(files?.live || files?.available);
    },
    save(state: T) {
      if (!ID.test(state.id)) throw new Error("Invalid run id");
      write(file(state.id), state);
      sweep();
    },
    saveClaimed(state: T): RunLease<T> {
      if (!ID.test(state.id)) throw new Error("Invalid run id");
      const files = filesFor(state.id);
      if (files?.live || files?.available) throw new Error("Run already exists");
      const lease = leaseFor(state.id);
      write(lease.path, state);
      return lease.open(state);
    },
    take(id: string, botId: string): T | null {
      const lease = claim(id, botId);
      if (!lease) return null;
      lease.commit();
      return lease.state;
    },
    *waiting() {
      for (const id of pauses()) {
        try {
          const state = read(file(id), id);
          if (state) yield state;
        } catch {}
      }
    },
  };
}
