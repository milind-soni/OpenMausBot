import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: mocks.execFile,
}));

import { killCliTree } from "./procs.ts";
import { captureWindowsChildren, windowsCaptureSettled, windowsChildren } from "./windows-cli-tree.ts";

function child(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid: 12345,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  }) as unknown as ChildProcess;
}

// Models Windows events on every host; CI's real Windows fixtures exercise actual processes.
// Captured worker 12346 counts as still running and 4194300 as gone; every other PID is the host's own.
const realProcess = process;
const GONE_WORKER = 4194300;
beforeEach(() => vi.stubGlobal("process", {
  ...realProcess, platform: "win32",
  kill: (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === 12346) return true;
    if (pid === GONE_WORKER) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    return realProcess.kill(pid, signal);
  },
}));
afterEach(() => { mocks.execFile.mockReset(); vi.unstubAllGlobals(); });

describe("Windows killCliTree", () => {
  it("releases an exited CLI without a snapshot before a close waiter prestarts its replacement", async () => {
    const proc = child();
    let occupied = true;
    proc.on("close", async () => {
      if (await killCliTree(proc, 0)) occupied = false;
    });
    const closed = once(proc, "close");
    Object.assign(proc, { exitCode: 0 });
    proc.emit("close", 0, null);
    await closed;
    expect(occupied).toBe(false);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("accepts successful taskkill after a confirmed exit without waiting for pipe closure", async () => {
    const proc = child();
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
      queueMicrotask(() => { Object.assign(proc, { exitCode: 0 }); callback(null, "", ""); });
      return {} as ChildProcess;
    });

    await expect(killCliTree(proc, 50)).resolves.toBe(true);
    expect(proc.listenerCount("exit")).toBe(0);
    expect(proc.listenerCount("close")).toBe(0);
  });

  it("does not resolve just because taskkill succeeded before the child exit", async () => {
    const proc = child();
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
      queueMicrotask(() => callback(null, "", ""));
      return {} as ChildProcess;
    });
    const finished = vi.fn();
    const stopped = killCliTree(proc, 1000).then(finished);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).not.toHaveBeenCalled();
    Object.assign(proc, { exitCode: 0 });
    proc.emit("exit", 0, null);
    await stopped;
    expect(finished).toHaveBeenCalledWith(true);
    expect(proc.listenerCount("exit")).toBe(0);
    expect(proc.listenerCount("close")).toBe(0);
  });

  it("reports uncertainty if taskkill succeeds but no exit is observed", async () => {
    const proc = child();
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
      queueMicrotask(() => callback(null, "", ""));
      return {} as ChildProcess;
    });
    await expect(killCliTree(proc, 10)).resolves.toBe(false);
    expect(proc.listenerCount("exit")).toBe(0);
    expect(proc.listenerCount("close")).toBe(0);
  });

  it("still reports a genuine taskkill timeout", async () => {
    mocks.execFile.mockImplementation(() => ({} as ChildProcess));

    await expect(killCliTree(child(), 10)).resolves.toBe(false);
  });
});

it("does not mistake the root closing for success with a captured survivor", async () => {
  const proc = child();
  const stamp = "638000000000000002";
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
    callback(null, "12345 " + process.pid + " " + stamp + "\n12346 12345 " + stamp, "");
  });
  await captureWindowsChildren(proc);
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
    queueMicrotask(() => {
      Object.assign(proc, { exitCode: 0 });
      proc.emit("close", 0, null);
      callback(new Error("worker still running"), "", "");
    });
  });
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error("denied"), "", ""));
  await expect(killCliTree(proc)).resolves.toBe(false);
  expect(proc.kill).not.toHaveBeenCalled();
});

it("tracks only descendants born after their verified parent, deepest first", () => {
  const snapshot = [
    "10 5 638000000000000002",
    "11 10 638000000000000003",
    "12 11 638000000000000004",
    "13 10 638000000000000001",
    "14 5 638000000000000005",
  ].join("\n");
  expect(windowsChildren(snapshot, 10, 5)?.map(row => row.pid)).toEqual([12, 11]);
  expect(windowsChildren(snapshot, 10, 6)).toBeNull();
  expect(windowsChildren(snapshot + "\n" + snapshot, 10, 5)).toBeNull();
});

it("checks surviving captured workers even when the parent exits during interrupt", async () => {
  const proc = child();
  const stamp = "638000000000000002";
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
    callback(null, "12345 " + process.pid + " " + stamp + "\n12346 12345 " + stamp, "");
  });
  await captureWindowsChildren(proc);
  Object.assign(proc, { exitCode: 0 });
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error("denied"), "", ""));
  await expect(killCliTree(proc)).resolves.toBe(false);
  expect(mocks.execFile.mock.calls[1]![2].env.OMB_CAPTURED_WORKERS).toBe("12346=" + stamp);
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, "stopped", ""));
  await expect(killCliTree(proc)).resolves.toBe(true);
  expect(proc.kill).not.toHaveBeenCalled();
});

it("keeps a snapshot taken while the parent was alive when it exits before the snapshot returns", async () => {
  const proc = child();
  const stamp = "638000000000000002";
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
    Object.assign(proc, { exitCode: 0 });
    callback(null, "12345 " + process.pid + " " + stamp + "\n12346 12345 " + stamp, "");
  });
  await captureWindowsChildren(proc);
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, "stopped", ""));
  await expect(killCliTree(proc)).resolves.toBe(true);
  expect(mocks.execFile.mock.calls[1]![2].env.OMB_CAPTURED_WORKERS).toBe("12346=" + stamp);
});

it("stops the workers a slow snapshot names, without holding the interrupt for it", async () => {
  vi.useFakeTimers();
  try {
    const proc = child();
    const stamp = "638000000000000002";
    // PowerShell answers after 6 s; like execFile, it is cut off at the timeout it was given.
    mocks.execFile.mockImplementationOnce((_file, _args, options, callback) => {
      setTimeout(() => options.timeout < 6_000 ? callback(new Error("timed out"), "", "")
        : callback(null, "12345 " + process.pid + " " + stamp + "\n12346 12345 " + stamp, ""), Math.min(options.timeout, 6_000));
    });
    const interrupted = vi.fn();
    void captureWindowsChildren(proc).then(interrupted);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(interrupted).toHaveBeenCalled();
    const settled = windowsCaptureSettled(proc);
    await vi.advanceTimersByTimeAsync(3_000);
    await settled;
    Object.assign(proc, { exitCode: 0 });
    mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, "stopped", ""));
    await expect(killCliTree(proc)).resolves.toBe(true);
    expect(mocks.execFile.mock.calls[1]?.[2].env.OMB_CAPTURED_WORKERS).toBe("12346=" + stamp);
  } finally { vi.useRealTimers(); }
});

it("keeps the root's stop result when the snapshot could not be taken", async () => {
  const proc = child();
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error("timed out"), "", ""));
  await captureWindowsChildren(proc);
  Object.assign(proc, { exitCode: 0 });
  await expect(killCliTree(proc)).resolves.toBe(true);
  expect(mocks.execFile).toHaveBeenCalledTimes(1);
});

it("skips the worker check when every captured worker is already gone", async () => {
  const proc = child();
  const stamp = "638000000000000002";
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
    callback(null, "12345 " + process.pid + " " + stamp + "\n" + GONE_WORKER + " 12345 " + stamp, "");
  });
  await captureWindowsChildren(proc);
  Object.assign(proc, { exitCode: 0 });
  await expect(killCliTree(proc)).resolves.toBe(true);
  expect(mocks.execFile).toHaveBeenCalledTimes(1);
});

it("refuses a snapshot whose root was created after the capture began", () => {
  const snapshot = "10 5 638000000000000002\n11 10 638000000000000003";
  expect(windowsChildren(snapshot, 10, 5, 638000000000000002n)?.map(row => row.pid)).toEqual([11]);
  expect(windowsChildren(snapshot, 10, 5, 638000000000000001n)).toBeNull();
});
