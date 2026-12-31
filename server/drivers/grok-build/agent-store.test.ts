// Concurrency, legacy migration, and corrupt-checkpoint recovery tests for Grok Build isolated agent stores.
import { spawn } from "node:child_process";
import * as syncFs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as timers from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonlLocalAgentStore, type LocalAgentStore, type SDKAgent } from "@cursor/sdk";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { AgentHost, BridgeError, type GrokBuildSdk } from "./agent-host.ts";
import {
  agentStoreDir,
  CorruptCheckpointError,
  createIsolatedAgentStore,
  prepareResumeStore,
  withDirectoryLock,
  type GrokBuildStore,
} from "./agent-store.ts";
import { GrokBuildDriver } from "./driver.ts";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>() }));
vi.mock("node:timers/promises", async (original) => ({ ...await original<typeof import("node:timers/promises")>() }));

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT_STORE_URL = pathToFileURL(join(HERE, "agent-store.ts")).href;
const CURSOR_SDK_ENTRY = createRequire(import.meta.url).resolve("@cursor/sdk");

let scratch: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;

beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "omb-grok-agent-store-"));
  vi.stubGlobal("fetch", async (url: string) => {
    if (String(url).endsWith("/v1/me")) {
      return new Response(JSON.stringify({ apiKeyName: "OpenMausBot", createdAt: "2026-12-01", userEmail: "paid@example.com" }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [{ id: "composer-2.5", displayName: "Composer 2.5" }] }), { status: 200 });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  recorder = undefined;
  vi.unstubAllGlobals();
  delete process.env.OMB_GROK_BUILD_TEST_SDK;
  await removeTempDir(scratch);
});

function runNode(scriptPath: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function writeConcurrentWorker(path: string): void {
  writeFileSync(path, `
import { createRequire } from "node:module";
const { JsonlLocalAgentStore } = createRequire(import.meta.url)(${JSON.stringify(CURSOR_SDK_ENTRY)});
const { createIsolatedAgentStore } = await import(${JSON.stringify(AGENT_STORE_URL)});

const [mode, storeDir, workerId, agentId] = process.argv.slice(2);
const sdk = { JsonlLocalAgentStore };
const store = createIsolatedAgentStore(sdk, storeDir);
const now = Date.now();

if (mode === "distinct-agent") {
  await store.agents.create({
    agent: { agentId, cwd: storeDir, status: "idle", createdAt: now, updatedAt: now },
  });
  const blobId = "blob-root-" + workerId;
  await store.checkpoints.create({ agentId, blobId, data: Buffer.from("checkpoint-" + workerId) });
  await store.agents.update({
    agent: {
      agentId,
      cwd: storeDir,
      status: "idle",
      createdAt: now,
      updatedAt: now + 1,
      latestCheckpoint: { schemaVersion: 1, rootBlobId: blobId },
    },
  });
  const runId = "run-" + workerId;
  await store.runs.create({
    run: { runId, agentId, turnNumber: 1, status: "finished", createdAt: now, updatedAt: now + 1 },
  });
  await store.runEvents.append({ runId, eventType: "done", payload: { workerId } });
} else if (mode === "same-agent") {
  for (let i = 0; i < 10; i += 1) {
    const blobId = workerId + "-blob-" + i;
    await store.checkpoints.create({
      agentId,
      blobId,
      data: Buffer.from(workerId + ":" + i),
    });
  }
}
`, "utf8");
}

function asLocalStore(store: GrokBuildStore): LocalAgentStore {
  return store as unknown as LocalAgentStore;
}

function makeFakeAgent(agentId: string, model = "composer-2.5"): SDKAgent {
  return {
    agentId,
    model: { id: model },
    close() {},
    async reload() {},
    async send() {
      throw new Error("unused in unit test");
    },
  } as unknown as SDKAgent;
}

function errno(code: string) {
  return Object.assign(new Error(code), { code });
}

describe("Grok Build store file contention", () => {
  const stale = JSON.stringify({ pid: process.pid, token: "orphan" });
  const acquire = (timeoutMs?: number) => withDirectoryLock(scratch, async () => "held", { timeoutMs });
  let lock: string;
  let reap: string;

  beforeEach(() => {
    lock = join(scratch, ".lock");
    reap = join(scratch, ".lock.reap");
    vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  });

  describe.each([
    ["writeFile", ".lock.reap"], ["readFile", ".lock.reap"], ["stat", ".lock.reap"],
    ["unlink", ".lock.reap"], ["readFile", ".lock"], ["unlink", ".lock"],
  ] as const)("%s on %s", (operation, file) => {
    it.each([
      ["win32", "EPERM"], ["win32", "EACCES"], ["win32", "EBUSY"], ["win32", "ENOSPC"],
      ["linux", "EPERM"], ["linux", "EACCES"], ["linux", "EBUSY"],
    ] as const)("handles %s %s without disturbing the lock or leaking the guard", async (platform, code) => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const failure = errno(code);
      const staleGuard = file === ".lock.reap" && operation !== "writeFile";
      writeFileSync(lock, stale);
      if (staleGuard) writeFileSync(reap, stale);
      const { writeFile, readFile, stat } = fs;
      const writes = vi.spyOn(fs, "writeFile");
      switch (operation) {
        case "writeFile": writes.mockImplementationOnce(writeFile).mockRejectedValueOnce(failure); break;
        case "stat": vi.spyOn(fs, "stat").mockImplementationOnce(stat).mockRejectedValueOnce(failure); break;
        case "readFile": vi.spyOn(fs, "readFile").mockImplementationOnce(readFile).mockRejectedValueOnce(failure); break;
        case "unlink": vi.spyOn(fs, "unlink").mockRejectedValueOnce(failure); break;
      }

      const retry = platform === "win32" && code !== "ENOSPC";
      const backoff = new Error("waiting to retry");
      vi.mocked(timers.setTimeout).mockRejectedValueOnce(backoff);
      await expect(acquire()).rejects.toBe(retry ? backoff : failure);
      expect(timers.setTimeout).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(readFileSync(lock, "utf8")).toBe(stale);
      expect(existsSync(reap)).toBe(staleGuard);

      if (!retry) return;
      if (operation === "writeFile") {
        const [path, failedGuard] = writes.mock.calls[1]!;
        expect(path).toBe(reap);
        writeFileSync(lock, String(failedGuard));
      }
      vi.mocked(timers.setTimeout).mockRejectedValue(new Error("lock still owned"));
      if (staleGuard) vi.mocked(timers.setTimeout).mockResolvedValueOnce(undefined);
      await expect(acquire()).resolves.toBe("held");
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(reap)).toBe(false);
    });
  });

  it("does not reclaim a lock replaced between inspection and acquiring the guard", async () => {
    const replacement = JSON.stringify({ pid: process.pid, token: "other owner" });
    writeFileSync(lock, stale);
    const { writeFile } = fs;
    vi.spyOn(fs, "writeFile").mockImplementationOnce(writeFile).mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      writeFileSync(lock, replacement);
    });
    await expect(acquire(0)).rejects.toThrow("Timed out waiting for agent store lock");
    expect(readFileSync(lock, "utf8")).toBe(replacement);
    expect(existsSync(reap)).toBe(false);
  });

  it.each([".lock", ".lock.reap"])("keeps the %s token live throughout a busy release", async (file) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const { unlink } = fs;
    const unlinks = vi.spyOn(fs, "unlink");
    if (file === ".lock.reap") {
      writeFileSync(lock, stale);
      unlinks.mockImplementationOnce(unlink);
    }
    unlinks.mockRejectedValueOnce(errno("EBUSY"));
    const other = join(scratch, "observer");
    mkdirSync(other);
    const observedLock = join(other, ".lock");
    vi.mocked(timers.setTimeout).mockImplementationOnce(async () => {
      writeFileSync(observedLock, readFileSync(join(scratch, file)));
      await expect(withDirectoryLock(other, async () => {}, { timeoutMs: 0 })).rejects.toThrow("Timed out");
    });
    await expect(acquire()).resolves.toBe("held");
    expect(existsSync(observedLock)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reap)).toBe(false);
  });

  it("rechecks ownership on each busy unlink and lets the next waiter in immediately", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const reads = vi.spyOn(fs, "readFile");
    const unlinks = vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EBUSY")).mockRejectedValueOnce(errno("EPERM"));
    await expect(acquire()).resolves.toBe("held");
    expect(unlinks).toHaveBeenCalledTimes(3);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(existsSync(lock)).toBe(false);
    await expect(acquire(0)).resolves.toBe("held");
    expect(timers.setTimeout).toHaveBeenCalledTimes(2);
  });

  it("leaves a new owner's lock intact after a sharing violation", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(errno("EACCES"));
    const unlinks = vi.spyOn(fs, "unlink").mockImplementationOnce(async () => {
      writeFileSync(lock, stale);
      throw errno("EBUSY");
    });
    await acquire();
    expect(unlinks).toHaveBeenCalledTimes(1);
    expect(readFileSync(lock, "utf8")).toBe(stale);
  });

  it("gives up after ten busy unlocks and retires the token", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const unlinks = vi.spyOn(fs, "unlink").mockRejectedValue(errno("EBUSY"));
    await expect(acquire()).resolves.toBe("held");
    expect(unlinks).toHaveBeenCalledTimes(10);
    expect(timers.setTimeout).toHaveBeenCalledTimes(9);
    unlinks.mockRestore();
    vi.mocked(timers.setTimeout).mockRejectedValue(new Error("token leaked"));
    await expect(acquire()).resolves.toBe("held");
  });

  it("times out when each existing lock disappears during inspection", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    writeFileSync(lock, stale);
    const reads = vi.spyOn(fs, "readFile").mockImplementation(async () => {
      now += 25;
      if (reads.mock.calls.length > 2) throw new Error("retried past deadline");
      throw errno("ENOENT");
    });
    await expect(acquire(50)).rejects.toThrow("Timed out waiting for agent store lock");
    expect(reads).toHaveBeenCalledTimes(2);
    expect(timers.setTimeout).not.toHaveBeenCalled();
  });

  it.each(["missing directory", "reclaimed lock", "backoff"])("checks the deadline after %s", async (step) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    if (step === "missing directory") vi.spyOn(fs, "writeFile").mockRejectedValueOnce(errno("ENOENT"));
    if (step === "reclaimed lock") writeFileSync(lock, stale);
    if (step === "backoff") {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      vi.spyOn(fs, "writeFile").mockRejectedValueOnce(errno("EBUSY"));
      vi.mocked(timers.setTimeout).mockImplementationOnce(async () => { now += 50; });
    }
    await expect(acquire(step === "backoff" ? 50 : 0)).rejects.toThrow("Timed out waiting for agent store lock");
    expect(existsSync(lock)).toBe(false);
  });
});

describe("Grok Build migration commit", () => {
  const agent = { agentId: "legacy", cwd: "original", status: "idle", createdAt: 1, updatedAt: 1 } as const;
  const resume = () => prepareResumeStore({ JsonlLocalAgentStore }, scratch, agent.agentId).then(asLocalStore);

  beforeEach(async () => {
    await new JsonlLocalAgentStore(scratch).agents.create({ agent });
    vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  });

  it("retries a busy Windows directory twice and publishes the staged agent", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(errno("EPERM")).mockRejectedValueOnce(errno("EPERM"));
    const store = await resume();
    expect(rename).toHaveBeenCalledTimes(3);
    expect(existsSync(rename.mock.calls[0]![0])).toBe(false);
    expect(await store.agents.get({ agentId: agent.agentId })).toMatchObject(agent);
  });

  describe.each([["win32", "EPERM"], ["linux", "EEXIST"], ["linux", "ENOTEMPTY"]] as const)("%s %s", (platform, code) => {
    it("rejects an incomplete destination even if staging cleanup is busy", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const dir = agentStoreDir(scratch, agent.agentId);
      mkdirSync(dir, { recursive: true });
      if (code !== "EEXIST") writeFileSync(join(dir, "runs.ndjson"), "");
      const failure = errno(code);
      const rename = vi.spyOn(fs, "rename").mockRejectedValue(failure);
      vi.spyOn(syncFs, "rmSync").mockImplementationOnce(() => { throw errno("EBUSY"); });
      await expect(resume()).rejects.toBe(failure);
      expect(rename).toHaveBeenCalledTimes(platform === "win32" ? 8 : 1);
      expect(existsSync(join(dir, "agents.ndjson"))).toBe(false);
    });

    it("reads the concurrent winner even if staging cleanup is busy", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async (_, destination) => {
        await new JsonlLocalAgentStore(String(destination)).agents.create({ agent: { ...agent, cwd: "winner" } });
        throw errno(code);
      });
      const cleanup = vi.spyOn(syncFs, "rmSync").mockImplementationOnce(() => { throw errno("EBUSY"); });
      const store = await resume();
      expect(rename).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledWith(rename.mock.calls[0]![0], { recursive: true, force: true });
      expect(cleanup).toHaveBeenCalledTimes(platform === "win32" ? 2 : 1);
      expect(await store.agents.get({ agentId: agent.agentId })).toMatchObject({ cwd: "winner" });
    });
  });
});

describe("Grok Build isolated agent store", () => {
  it("isolates concurrent child processes writing distinct agents without corrupting any store", async () => {
    const storeDir = join(scratch, "agents");
    const workerPath = join(scratch, "worker.mjs");
    writeConcurrentWorker(workerPath);

    const results = await Promise.all(
      [0, 1, 2, 3].map((idx) => runNode(workerPath, ["distinct-agent", storeDir, String(idx), `agent-mp-${idx}`])),
    );
    for (const res of results) {
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
    }

    for (const idx of [0, 1, 2, 3]) {
      const agentId = `agent-mp-${idx}`;
      expect(existsSync(join(agentStoreDir(storeDir, agentId), "agents.ndjson"))).toBe(true);
      const resumed = asLocalStore(await prepareResumeStore({ JsonlLocalAgentStore }, storeDir, agentId));
      const doc = await resumed.agents.get({ agentId });
      expect(doc?.latestCheckpoint?.rootBlobId).toBe(`blob-root-${idx}`);
      const rootBytes = await resumed.checkpoints.get({ agentId, blobId: `blob-root-${idx}` });
      expect(Buffer.from(rootBytes!).toString("utf8")).toBe(`checkpoint-${idx}`);
      const run = await resumed.runs.get({ agentId, runId: `run-${idx}` });
      expect(run?.status).toBe("finished");
      const events = await resumed.runEvents.list({ runId: `run-${idx}` });
      expect(events.items).toHaveLength(1);
      expect(events.items[0]?.payload).toEqual({ workerId: String(idx) });
    }
  }, 30_000);

  it("serializes concurrent child processes writing blobs to the same agentId", async () => {
    const storeDir = join(scratch, "agents");
    const workerPath = join(scratch, "worker.mjs");
    writeConcurrentWorker(workerPath);

    const agentId = "agent-shared-target";
    const now = Date.now();
    const initial = asLocalStore(createIsolatedAgentStore({ JsonlLocalAgentStore }, storeDir, agentId));
    await initial.agents.create({ agent: { agentId, cwd: storeDir, status: "idle", createdAt: now, updatedAt: now } });

    const [p1, p2] = await Promise.all([
      runNode(workerPath, ["same-agent", storeDir, "p1", agentId]),
      runNode(workerPath, ["same-agent", storeDir, "p2", agentId]),
    ]);
    expect(p1).toEqual({ code: 0, stderr: "" });
    expect(p2).toEqual({ code: 0, stderr: "" });

    const listed = await initial.checkpoints.list({ filter: { agentIds: [agentId], limit: 100 } });
    expect(listed.items).toHaveLength(20);
    for (const prefix of ["p1", "p2"]) {
      for (let i = 0; i < 10; i += 1) {
        const blob = await initial.checkpoints.get({ agentId, blobId: `${prefix}-blob-${i}` });
        expect(Buffer.from(blob!).toString("utf8")).toBe(`${prefix}:${i}`);
      }
    }
  }, 30_000);

  it("reclaims stale dead-PID and orphaned self-PID locks atomically across waiters", async () => {
    const dir = join(scratch, "stale-lock-dir");
    mkdirSync(dir, { recursive: true });
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
      const pid = child.pid;
      child.on("error", reject);
      child.on("close", () => resolve(pid!));
    });
    writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: deadPid, token: `${deadPid}:stale`, at: Date.now() }));

    const outcome = await withDirectoryLock(dir, async () => "acquired");
    expect(outcome).toBe("acquired");
    expect(existsSync(join(dir, ".lock"))).toBe(false);
    expect(existsSync(join(dir, ".lock.reap"))).toBe(false);

    // An orphaned lock bearing process.pid with a foreign token (simulated PID reuse) is also reclaimed.
    writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: process.pid, token: `${process.pid}:previous-incarnation`, at: Date.now() }));
    const reused = await withDirectoryLock(dir, async () => "reclaimed-self-pid");
    expect(reused).toBe("reclaimed-self-pid");
    expect(existsSync(join(dir, ".lock"))).toBe(false);

    // A lock older than any single store write is reclaimed even when its pid now names a live process (pid reuse).
    const livePid = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 10000)"]);
    try {
      writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: livePid.pid, token: `${livePid.pid}:reused`, at: Date.now() }));
      const aged = new Date(Date.now() - 120_000);
      utimesSync(join(dir, ".lock"), aged, aged);
      expect(await withDirectoryLock(dir, async () => "aged-out", { timeoutMs: 2_000 })).toBe("aged-out");
      expect(existsSync(join(dir, ".lock"))).toBe(false);
    } finally {
      livePid.kill();
    }

    // Two child processes racing to reclaim the same dead lock and write distinct blobs must both succeed intact.
    const workerPath = join(scratch, "worker-reclaim.mjs");
    writeConcurrentWorker(workerPath);
    const storeDir = join(scratch, "stale-contention-store");
    const agentId = "agent-stale-contention";
    const now = Date.now();
    const initial = asLocalStore(createIsolatedAgentStore({ JsonlLocalAgentStore }, storeDir, agentId));
    await initial.agents.create({ agent: { agentId, cwd: storeDir, status: "idle", createdAt: now, updatedAt: now } });
    writeFileSync(join(agentStoreDir(storeDir, agentId), ".lock"), JSON.stringify({ pid: deadPid, token: `${deadPid}:stale`, at: Date.now() }));
    const [w1, w2] = await Promise.all([
      runNode(workerPath, ["same-agent", storeDir, "r1", agentId]),
      runNode(workerPath, ["same-agent", storeDir, "r2", agentId]),
    ]);
    expect(w1).toEqual({ code: 0, stderr: "" });
    expect(w2).toEqual({ code: 0, stderr: "" });
    expect((await initial.checkpoints.list({ filter: { agentIds: [agentId], limit: 100 } })).items).toHaveLength(20);

    // If a live process holds .lock.reap while .lock is stale, acquisition respects timeoutMs instead of spinning forever.
    const reapDir = join(scratch, "reap-timeout-dir");
    mkdirSync(reapDir, { recursive: true });
    writeFileSync(join(reapDir, ".lock"), JSON.stringify({ pid: deadPid, token: `${deadPid}:stale`, at: Date.now() }));
    const liveReaper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 5000)"]);
    try {
      writeFileSync(join(reapDir, ".lock.reap"), JSON.stringify({ pid: liveReaper.pid, token: `${liveReaper.pid}:reap`, at: Date.now() }));
      await expect(withDirectoryLock(reapDir, async () => "never", { timeoutMs: 80 })).rejects.toThrow(/Timed out waiting for agent store lock/);
    } finally {
      liveReaper.kill();
    }
  }, 30_000);

  it("lazily migrates intact legacy agents without modifying legacy files and rejects corrupt checkpoints", async () => {
    const storeDir = join(scratch, "legacy-store");
    const legacy = new JsonlLocalAgentStore(storeDir);
    const now = Date.now();

    // Seed agent-legacy-a with >50 checkpoints and >50 runs to cover pagination loops.
    await legacy.agents.create({
      agent: {
        agentId: "agent-legacy-a",
        cwd: scratch,
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
    });
    for (let i = 0; i < 60; i += 1) {
      await legacy.checkpoints.create({
        agentId: "agent-legacy-a",
        blobId: `blob-${String(i).padStart(3, "0")}`,
        data: Buffer.from(`data-${i}`),
      });
    }
    await legacy.agents.update({
      agent: {
        agentId: "agent-legacy-a",
        cwd: scratch,
        status: "idle",
        createdAt: now,
        updatedAt: now + 1,
        latestCheckpoint: { schemaVersion: 1, rootBlobId: "blob-059" },
      },
    });
    for (let i = 0; i < 55; i += 1) {
      const runId = `run-a-${String(i).padStart(3, "0")}`;
      await legacy.runs.create({
        run: { runId, agentId: "agent-legacy-a", turnNumber: i + 1, status: "finished", createdAt: now, updatedAt: now + i },
      });
      if (i === 54) {
        await legacy.runEvents.append({ runId, eventType: "summary", payload: { index: i }, idempotencyKey: `k-${i}` });
      }
    }

    await legacy.agents.create({
      agent: {
        agentId: "agent-legacy-b",
        cwd: scratch,
        status: "idle",
        createdAt: now,
        updatedAt: now,
        latestCheckpoint: { schemaVersion: 1, rootBlobId: "blob-b-root" },
      },
    });
    await legacy.checkpoints.create({
      agentId: "agent-legacy-b",
      blobId: "blob-b-root",
      data: Buffer.from("root-b"),
    });

    await legacy.agents.create({
      agent: {
        agentId: "agent-legacy-corrupt",
        cwd: scratch,
        status: "idle",
        createdAt: now,
        updatedAt: now,
        latestCheckpoint: { schemaVersion: 1, rootBlobId: "missing-blob" },
      },
    });

    // Pin a historical createdAt in legacy run_events.ndjson to verify migration preserves event timestamps.
    const historicalIso = "2024-01-15T12:34:56.789Z";
    const runEventsRaw = readFileSync(join(storeDir, "run_events.ndjson"), "utf8").trim().split("\n").map((line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      return JSON.stringify({ ...record, createdAt: historicalIso });
    }).join("\n");
    writeFileSync(join(storeDir, "run_events.ndjson"), `${runEventsRaw}\n`, "utf8");

    const files = ["agents.ndjson", "checkpoints.ndjson", "runs.ndjson", "run_events.ndjson"] as const;
    const beforeBytes = Object.fromEntries(files.map((name) => [name, readFileSync(join(storeDir, name))]));

    // Concurrent migration of agent-legacy-a plus agent-legacy-b.
    const [migratedA1, migratedB, migratedA2] = await Promise.all([
      prepareResumeStore({ JsonlLocalAgentStore }, storeDir, "agent-legacy-a"),
      prepareResumeStore({ JsonlLocalAgentStore }, storeDir, "agent-legacy-b"),
      prepareResumeStore({ JsonlLocalAgentStore }, storeDir, "agent-legacy-a"),
    ]);

    for (const name of files) {
      expect(readFileSync(join(storeDir, name)).equals(beforeBytes[name]!)).toBe(true);
    }

    const storeA = asLocalStore(migratedA1);
    const storeA2 = asLocalStore(migratedA2);
    expect(Buffer.from((await storeA2.checkpoints.get({ agentId: "agent-legacy-a", blobId: "blob-059" }))!).toString("utf8")).toBe("data-59");
    expect((await storeA.checkpoints.list({ filter: { agentIds: ["agent-legacy-a"], limit: 100 } })).items).toHaveLength(60);
    expect((await storeA.runs.list({ filter: { agentIds: ["agent-legacy-a"], limit: 100 } })).items).toHaveLength(55);
    const lastRunEvents = await storeA.runEvents.list({ runId: "run-a-054" });
    expect(lastRunEvents.items).toHaveLength(1);
    expect(lastRunEvents.items[0]?.payload).toEqual({ index: 54 });
    expect(lastRunEvents.items[0]?.createdAt).toBe(Date.parse(historicalIso));

    const storeB = asLocalStore(migratedB);
    expect(Buffer.from((await storeB.checkpoints.get({ agentId: "agent-legacy-b", blobId: "blob-b-root" }))!).toString("utf8")).toBe("root-b");

    // Legacy missing root blob fails without creating an isolated folder.
    await expect(prepareResumeStore({ JsonlLocalAgentStore }, storeDir, "agent-legacy-corrupt")).rejects.toThrow(CorruptCheckpointError);
    expect(existsSync(agentStoreDir(storeDir, "agent-legacy-corrupt"))).toBe(false);

    // Corrupt JSONL line in legacy store also surfaces CorruptCheckpointError.
    const corruptJsonDir = join(scratch, "corrupt-json-store");
    mkdirSync(corruptJsonDir, { recursive: true });
    writeFileSync(join(corruptJsonDir, "agents.ndjson"), "{\"agentId\":\"a1\",\"cwd\":\"x\",\"status\":\"idle\",\"createdAt\":1,\"updatedAt\":1}\n{bad-json\n{\"agentId\":\"a2\",\"cwd\":\"x\",\"status\":\"idle\",\"createdAt\":1,\"updatedAt\":1}\n");
    await expect(prepareResumeStore({ JsonlLocalAgentStore }, corruptJsonDir, "a1")).rejects.toThrow(CorruptCheckpointError);

    // Already-isolated agent with missing root blob rejects as CorruptCheckpointError too.
    const isoCorruptStore = asLocalStore(createIsolatedAgentStore({ JsonlLocalAgentStore }, storeDir, "agent-isolated-corrupt"));
    await isoCorruptStore.agents.create({
      agent: {
        agentId: "agent-isolated-corrupt",
        cwd: scratch,
        status: "idle",
        createdAt: now,
        updatedAt: now,
        latestCheckpoint: { schemaVersion: 1, rootBlobId: "gone-blob" },
      },
    });
    await expect(prepareResumeStore({ JsonlLocalAgentStore }, storeDir, "agent-isolated-corrupt")).rejects.toThrow(CorruptCheckpointError);
  }, 30_000);
});

describe("AgentHost checkpoint isolation and corruption handling", () => {
  it("isolates created agents, flags corrupt resume stores, and evicts mid-prompt corrupt sessions", async () => {
    const storeDir = join(scratch, "host-store");
    const sdk: GrokBuildSdk = {
      JsonlLocalAgentStore,
      Agent: {
        async create(options) {
          const agentId = `agent-${Math.random().toString(36).slice(2, 10)}`;
          const store = options.local!.store as unknown as LocalAgentStore;
          const now = Date.now();
          await store.agents.create({ agent: { agentId, cwd: scratch, status: "idle", createdAt: now, updatedAt: now } });
          return makeFakeAgent(agentId);
        },
        async resume(agentId) {
          return makeFakeAgent(agentId);
        },
      },
    };

    const host = new AgentHost({
      sdk,
      policy: { sandbox: false, autoReview: false, settingSources: [] },
      storeDir,
      defaultModel: "composer-2.5",
      notify: () => {},
    });
    host.authenticate("key_test_1234");

    const id1 = await host.newSession(scratch, []);
    const id2 = await host.newSession(scratch, []);
    expect(existsSync(join(agentStoreDir(storeDir, id1), "agents.ndjson"))).toBe(true);
    expect(existsSync(join(agentStoreDir(storeDir, id2), "agents.ndjson"))).toBe(true);

    // Missing root blob in loadSession produces grokBuild: "corrupt_checkpoint".
    const brokenId = "agent-broken-resume";
    const brokenStore = new JsonlLocalAgentStore(agentStoreDir(storeDir, brokenId));
    await brokenStore.agents.create({
      agent: {
        agentId: brokenId,
        cwd: scratch,
        status: "idle",
        createdAt: 1,
        updatedAt: 1,
        latestCheckpoint: { schemaVersion: 1, rootBlobId: "missing-root" },
      },
    });
    let loadErr: unknown;
    try {
      await host.loadSession(brokenId, scratch, []);
    } catch (error) {
      loadErr = error;
    }
    expect(loadErr).toBeInstanceOf(BridgeError);
    expect((loadErr as BridgeError).data?.grokBuild).toBe("corrupt_checkpoint");

    // Mid-prompt corrupt checkpoint throws grokBuild: "corrupt_checkpoint" and evicts the session.
    const corruptAgentSdk: GrokBuildSdk = {
      JsonlLocalAgentStore,
      Agent: {
        async create() {
          return {
            agentId: "agent-prompt-corrupt",
            model: { id: "composer-2.5" },
            close() {},
            async reload() {},
            async send() {
              throw new Error("Corrupt local agent checkpoint: missing root blob deadbeef for agent agent-prompt-corrupt");
            },
          } as unknown as SDKAgent;
        },
        async resume() {
          return makeFakeAgent("agent-prompt-corrupt");
        },
      },
    };
    const host2 = new AgentHost({
      sdk: corruptAgentSdk,
      policy: { sandbox: false, autoReview: false, settingSources: [] },
      storeDir,
      defaultModel: "composer-2.5",
      notify: () => {},
    });
    host2.authenticate("key_test_1234");
    const s = await host2.newSession(scratch, []);
    await expect(host2.prompt(s, [{ type: "text", text: "hi" }])).rejects.toMatchObject({ data: { grokBuild: "corrupt_checkpoint" } });
    await expect(host2.prompt(s, [{ type: "text", text: "again" }])).rejects.toThrow(/Unknown Grok Build session/);
  });

  it("rejects queued prompts behind an evicted session and never lets an evicted run close a replacement", async () => {
    const storeDir = join(scratch, "host-queue-store");
    let sendCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let closedFirst = 0;
    const sharedId = "agent-overlap";

    const sdk: GrokBuildSdk = {
      JsonlLocalAgentStore,
      Agent: {
        async create() {
          throw new Error("unused");
        },
        async resume(agentId) {
          const instanceIndex = sendCalls === 0 ? 1 : 2;
          return {
            agentId,
            model: { id: "composer-2.5" },
            close() {
              if (instanceIndex === 1) closedFirst += 1;
            },
            async reload() {},
            async send() {
              sendCalls += 1;
              if (instanceIndex === 1) {
                return {
                  id: "run-1",
                  status: "running",
                  async wait() {
                    await firstGate;
                    throw new Error(`Corrupt local agent checkpoint: missing root blob deadbeef for agent ${agentId}`);
                  },
                  async cancel() {},
                  async *stream() {},
                };
              }
              return {
                id: "run-2",
                status: "finished",
                async wait() { return { id: "run-2", status: "finished" }; },
                async cancel() {},
                async *stream() {},
              };
            },
          } as unknown as SDKAgent;
        },
      },
    };

    const host = new AgentHost({
      sdk,
      policy: { sandbox: false, autoReview: false, settingSources: [] },
      storeDir,
      defaultModel: "composer-2.5",
      notify: () => {},
    });
    host.authenticate("key_test_1234");

    await host.loadSession(sharedId, scratch, []);
    const firstPrompt = host.prompt(sharedId, [{ type: "text", text: "first" }]);
    const queuedPrompt = host.prompt(sharedId, [{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "queued" }]);

    // Queued prompt rejects cleanly without invoking agent.send on the closed session.
    releaseFirst();
    await expect(firstPrompt).rejects.toMatchObject({ data: { grokBuild: "corrupt_checkpoint" } });
    await expect(queuedPrompt).rejects.toThrow(/Unknown Grok Build session/);
    expect(sendCalls).toBe(1);
    expect(closedFirst).toBe(1);

    // Reloading while an older session's run is still pending must not let the old corrupt rejection evict the replacement.
    let releaseStaleRun!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStaleRun = resolve; });
    let staleClosed = 0;
    let freshClosed = 0;
    let loadCount = 0;
    const overlapHost = new AgentHost({
      sdk: {
        JsonlLocalAgentStore,
        Agent: {
          async create() { throw new Error("unused"); },
          async resume(agentId) {
            loadCount += 1;
            const which = loadCount;
            return {
              agentId,
              model: { id: "composer-2.5" },
              close() { if (which === 1) staleClosed += 1; else freshClosed += 1; },
              async reload() {},
              async send() {
                if (which === 1) {
                  return {
                    id: "stale-run",
                    status: "running",
                    async wait() {
                      await staleGate;
                      throw new Error(`Corrupt local agent checkpoint: missing root blob deadbeef for agent ${agentId}`);
                    },
                    async cancel() {},
                    async *stream() {},
                  };
                }
                return {
                  id: "fresh-run",
                  status: "finished",
                  async wait() { return { id: "fresh-run", status: "finished" }; },
                  async cancel() {},
                  async *stream() {},
                };
              },
            } as unknown as SDKAgent;
          },
        },
      },
      policy: { sandbox: false, autoReview: false, settingSources: [] },
      storeDir,
      defaultModel: "composer-2.5",
      notify: () => {},
    });
    overlapHost.authenticate("key_test_1234");

    await overlapHost.loadSession(sharedId, scratch, []);
    const stalePrompt = overlapHost.prompt(sharedId, [{ type: "text", text: "old" }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    overlapHost.close(sharedId);
    await overlapHost.loadSession(sharedId, scratch, []);
    releaseStaleRun();
    await expect(stalePrompt).rejects.toMatchObject({ data: { grokBuild: "corrupt_checkpoint" } });
    expect(staleClosed).toBe(2);
    expect(freshClosed).toBe(0);
    await expect(overlapHost.prompt(sharedId, [{ type: "text", text: "fresh" }])).resolves.toMatchObject({ stopReason: "end_turn" });
  });
});

function writeRealStoreTestSdk(sdkPath: string, corruptTriggerFile: string): void {
  writeFileSync(sdkPath, `
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
const { JsonlLocalAgentStore } = createRequire(import.meta.url)(${JSON.stringify(CURSOR_SDK_ENTRY)});
export { JsonlLocalAgentStore };

function makeAgent(agentId, store) {
  return {
    agentId,
    model: { id: "composer-2.5" },
    close() {},
    async reload() {},
    async send(message, options = {}) {
      const emit = (update) => options.onDelta?.({ update });
      if (existsSync(${JSON.stringify(corruptTriggerFile)})) {
        throw new Error("Corrupt local agent checkpoint: missing root blob badroot for agent " + agentId);
      }
      const text = typeof message === "string" ? message : message.text;
      const finished = (async () => {
        const blobId = "blob-" + randomUUID();
        await store.checkpoints.create({ agentId, blobId, data: Buffer.from("ckpt") });
        const doc = await store.agents.get({ agentId });
        if (doc) {
          await store.agents.update({
            agent: { ...doc, updatedAt: Date.now(), latestCheckpoint: { schemaVersion: 1, rootBlobId: blobId } },
          });
        }
        emit({ type: "text-delta", text: "Recovered: " + text.slice(0, 60) });
        emit({ type: "turn-ended", usage: { inputTokens: 10, outputTokens: 5 } });
        return { id: "run-" + randomUUID(), status: "finished", result: "Recovered" };
      })();
      return { id: "run-" + randomUUID(), status: "running", wait: () => finished, async cancel() {}, async *stream() {} };
    },
  };
}

export const Agent = {
  async create(options) {
    const agentId = "agent-" + randomUUID();
    const store = options.local.store;
    const now = Date.now();
    await store.agents.create({ agent: { agentId, cwd: options.local.cwd, status: "idle", createdAt: now, updatedAt: now } });
    return makeAgent(agentId, store);
  },
  async resume(agentId, options) {
    const store = options.local.store;
    const doc = await store.agents.get({ agentId });
    if (!doc) {
      const err = new Error("Agent " + agentId + " not found");
      err.name = "AgentNotFoundError";
      throw err;
    }
    return makeAgent(agentId, store);
  },
};

export const Cursor = { auth: { async login() { return {}; } } };
`, "utf8");
}

describe("GrokBuildDriver corrupt checkpoint recovery", () => {
  async function startWithRealStoreSdk(sdkPath: string) {
    process.env.OMB_GROK_BUILD_TEST_SDK = sdkPath;
    instance = await GrokBuildDriver.create({
      instanceId: `grok-build-recovery-${Math.random().toString(36).slice(2)}`,
      displayName: undefined,
      enabled: true,
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        CURSOR_API_KEY: "key_paid_account_p2p2",
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      },
      config: GrokBuildDriver.decodeConfig({}),
    });
    recorder = recordEvents(instance.adapter);
  }

  it("rebuilds automatically into an isolated session when session/load encounters a corrupt legacy checkpoint", async () => {
    const sdkPath = join(scratch, "real-store-sdk.mjs");
    const triggerFile = join(scratch, "corrupt-trigger");
    writeRealStoreTestSdk(sdkPath, triggerFile);

    const brokenId = "agent-broken-legacy";
    const legacyStore = new JsonlLocalAgentStore(join(scratch, ".grok-build", "agents"));
    await legacyStore.agents.create({
      agent: {
        agentId: brokenId,
        cwd: scratch,
        status: "idle",
        createdAt: 1,
        updatedAt: 1,
        latestCheckpoint: { schemaVersion: 1, rootBlobId: "missing-root-blob" },
      },
    });

    await startWithRealStoreSdk(sdkPath);
    const { turnId } = await instance!.adapter.sendTurn({
      threadId: "thread-corrupt-load",
      text: "Continue please.",
      cwd: scratch,
      approvalMode: "full",
      model: "composer-2.5",
      resumeCursor: brokenId,
      recoveryText: "Previous conversation summary\n\nContinue please.",
    });
    const done = await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
    expect(done).toMatchObject({ type: "turn.completed", ok: true });

    const started = recorder!.events.find((event) => event.turnId === turnId && event.type === "session.started") as
      | { sessionId: string; rebuilt?: boolean }
      | undefined;
    expect(started?.rebuilt).toBe(true);
    expect(started?.sessionId).toMatch(/^agent-/);
    expect(started?.sessionId).not.toBe(brokenId);
    expect(existsSync(join(agentStoreDir(join(scratch, ".grok-build", "agents"), started!.sessionId), "agents.ndjson"))).toBe(true);
  }, 30_000);

  it("reports plain words on mid-prompt corrupt checkpoint and rebuilds on the next turn", async () => {
    const sdkPath = join(scratch, "real-store-sdk.mjs");
    const triggerFile = join(scratch, "corrupt-trigger");
    writeRealStoreTestSdk(sdkPath, triggerFile);

    await startWithRealStoreSdk(sdkPath);
    const first = await instance!.adapter.sendTurn({
      threadId: "thread-corrupt-prompt",
      text: "Hello.",
      cwd: scratch,
      approvalMode: "full",
      model: "composer-2.5",
    });
    const done1 = await recorder!.until((event) => event.turnId === first.turnId && event.type === "turn.completed", 20_000);
    expect(done1).toMatchObject({ ok: true });
    const session1 = (recorder!.events.find((event) => event.turnId === first.turnId && event.type === "session.started") as { sessionId: string }).sessionId;

    // Trigger corrupt checkpoint mid-prompt on turn 2.
    writeFileSync(triggerFile, "corrupt");
    const second = await instance!.adapter.sendTurn({
      threadId: "thread-corrupt-prompt",
      text: "Second message.",
      cwd: scratch,
      approvalMode: "full",
      model: "composer-2.5",
      resumeCursor: session1,
    });
    const done2 = await recorder!.until((event) => event.turnId === second.turnId && event.type === "turn.completed", 20_000);
    expect(done2).toMatchObject({ ok: false });
    const errEvent = recorder!.events.find((event) => event.turnId === second.turnId && event.type === "runtime.error") as
      | { message?: string }
      | undefined;
    expect(errEvent?.message).toMatch(/saved session checkpoint could not be read/i);
    expect(errEvent?.message).not.toMatch(/missing root blob/i);

    // Clear trigger and resend with resumeCursor pointing to broken session1: acp/core skips load and rebuilds cleanly.
    await removeTempDir(triggerFile);
    const third = await instance!.adapter.sendTurn({
      threadId: "thread-corrupt-prompt",
      text: "Retry after checkpoint failure.",
      cwd: scratch,
      approvalMode: "full",
      model: "composer-2.5",
      resumeCursor: session1,
      recoveryText: "Earlier messages\n\nRetry after checkpoint failure.",
    });
    const done3 = await recorder!.until((event) => event.turnId === third.turnId && event.type === "turn.completed", 20_000);
    expect(done3).toMatchObject({ ok: true });
    const started3 = recorder!.events.find((event) => event.turnId === third.turnId && event.type === "session.started") as
      | { sessionId: string; rebuilt?: boolean }
      | undefined;
    expect(started3?.rebuilt).toBe(true);
    expect(started3?.sessionId).not.toBe(session1);
  }, 30_000);
});
