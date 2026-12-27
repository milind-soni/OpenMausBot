import { spawn, type ExecFileOptions } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { captureCliTree, killCliTree, spawnCli } from "./procs.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { captureWindowsChildren, windowsCaptureSettled } from "./windows-cli-tree.ts";

// The app gives PowerShell ten seconds for its list of processes. A busy Windows machine can take longer, and then no
// worker is captured (kill-tree-windows.test.ts), so here it gets a minute.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const execFile = (file: string, args: string[], options: ExecFileOptions, done: Parameters<typeof actual.execFile>[3]) =>
    actual.execFile(file, args, file.endsWith("powershell.exe") ? { ...options, timeout: 60_000 } : options, done);
  return { ...actual, execFile };
});

const IDLE = "setInterval(() => {}, 1000)";
const STUBBORN = `process.on('SIGTERM', () => {}); console.log(process.pid); ${IDLE}`;

function reportedPid(stdout: Readable): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("process did not report its pid")), 5_000);
    stdout.once("data", (chunk) => {
      clearTimeout(timer);
      resolve(Number(String(chunk).trim()));
    });
  });
}

/** A Linux process that has exited but waits to be collected (an orphan's new parent may take a moment) still answers
 * kill(pid, 0); killCliTree counts it as stopped, and so does this. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
  } catch {
    return false;
  }
}

describe("killCliTree", () => {
  it("owns stdin pipe errors before a CLI can be force-stopped", async () => {
    const child = spawnCli(process.execPath, ["-e", IDLE], { stdio: ["pipe", "pipe", "pipe"] });
    try {
      expect(child.stdin.listenerCount("error")).toBeGreaterThan(0);
    } finally {
      await expect(killCliTree(child)).resolves.toBe(true);
    }
  });

  it("reaps a grandchild, not just the process it was handed", async () => {
    const parent = spawnCli(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "ignore" });` +
          `console.log(c.pid); ${IDLE}`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let grandchild = 0;
    try {
      grandchild = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("helper did not report its pid")), 5_000);
        parent.stdout!.once("data", (chunk) => {
          clearTimeout(timer);
          resolve(Number(String(chunk).trim()));
        });
      });
      expect(grandchild).toBeGreaterThan(0);
      expect(alive(grandchild)).toBe(true);

      await expect(killCliTree(parent)).resolves.toBe(true);

      // A POSIX parent stays a live pid as a zombie until Node reaps it, so read its death off the child object.
      const exited = () => parent.exitCode !== null || parent.signalCode !== null;
      const deadline = Date.now() + 10_000;
      while ((alive(grandchild) || !exited()) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(alive(grandchild)).toBe(false);
      expect(exited()).toBe(true);
    } finally {
      await killCliTree(parent);
      if (grandchild && alive(grandchild)) {
        try {
          process.kill(grandchild, "SIGKILL");
        } catch {
        }
      }
    }
  }, 20_000);

  it.runIf(process.platform === "linux").each([false, true])("stops a captured detached helper after protocol reparenting (root exited: %s)", async (exitFirst) => {
    const parent = spawnCli(process.execPath, ["-e", `
      const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(STUBBORN)}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      c.stdout.once('data', (pid) => process.stdout.write(pid));
      process.stdin.on('data', () => process.exit(0));
      ${IDLE};
    `], { stdio: ["pipe", "pipe", "pipe"] });
    let helper = 0;
    try {
      helper = await reportedPid(parent.stdout);
      captureCliTree(parent);
      if (exitFirst) {
        const closed = once(parent, "close");
        parent.stdin.write("interrupt\n");
        await closed;
      }
      await expect(killCliTree(parent, 80)).resolves.toBe(true);
      let running = false;
      try {
        const stat = readFileSync(`/proc/${helper}/stat`, "utf8");
        running = !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
      } catch {}
      expect(running).toBe(false);
    } finally {
      await killCliTree(parent, 0);
      if (helper && alive(helper)) {
        try { process.kill(helper, "SIGKILL"); } catch {}
      }
    }
  });

  /** A stand-in for Hermes' gateway: it starts one child and prints "<its pid> <child pid>". */
  const GATEWAY = `
    const s = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`console.log(process.pid); ${IDLE}`)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    s.stdout.once('data', (pid) => console.log(process.pid + ' ' + String(pid).trim()));
    ${IDLE};
  `;

  /** Reads "<gateway pid> <gateway pid> <its child pid>" from the launcher. The launcher prints the gateway's pid as soon
   * as it starts it, so cleanup can end the gateway's group even when the rest never comes. */
  function gatewayPids(parent: ReturnType<typeof spawnCli>, started: { group: number }): Promise<number[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the gateway did not report its pids")), 5_000);
      let line = "";
      parent.stdout!.on("data", (chunk) => {
        line += String(chunk);
        if (!started.group && line.includes(" ")) started.group = Number(line.split(" ")[0]);
        if (!line.includes("\n")) return;
        clearTimeout(timer);
        resolve(line.trim().split(" ").slice(1).map(Number));
      });
    });
  }

  it.runIf(process.platform === "linux").each([true, false])("leaves a gateway the CLI started to outlive it, and that gateway's own children, running (gateway command: %s)", async (isGateway) => {
    // Hermes starts it as `python -m hermes_cli.main gateway run --quiet --idle-exit`; any other command with the same
    // inherited variable is still stopped.
    const gatewayArgs = ['-e', GATEWAY, ...(isGateway ? ['gateway', 'run', '--quiet'] : [])];
    const parent = spawnCli(process.execPath, ["-e", `
      const c = require('node:child_process').spawn(process.execPath, ${JSON.stringify(gatewayArgs)}, {
        detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, HERMES_GATEWAY_DETACHED: '1' },
      });
      process.stdout.write(c.pid + ' ');
      c.stdout.once('data', (pids) => process.stdout.write(pids));
      ${IDLE};
    `], { stdio: ["pipe", "pipe", "pipe"] });
    const started = { group: 0 };
    try {
      const kept = await gatewayPids(parent, started);
      expect(kept).toHaveLength(2);
      captureCliTree(parent);
      await expect(killCliTree(parent, 80)).resolves.toBe(true);
      expect(kept.map(alive)).toEqual([isGateway, isGateway]);
    } finally {
      await killCliTree(parent, 0);
      if (started.group) try { process.kill(-started.group, "SIGKILL"); } catch {}
    }
  }, 20_000);

  it.runIf(process.platform === "linux")("leaves a gateway running that was recorded before it became one", async () => {
    // A fork shows its launcher's command line and environment until it execs into the gateway.
    const parent = spawnCli(process.execPath, ["-e", `
      const c = require('node:child_process').spawn('/bin/sh', ['-c', 'read go; exec env HERMES_GATEWAY_DETACHED=1 "$0" -e "$1" gateway run', process.execPath, ${JSON.stringify(GATEWAY)}], {
        detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      process.stdout.write(c.pid + ' ');
      process.stdin.once('data', () => c.stdin.write('go\\n'));
      c.stdout.once('data', (pids) => process.stdout.write(pids));
      ${IDLE};
    `], { stdio: ["pipe", "pipe", "pipe"] });
    const started = { group: 0 };
    try {
      const pids = gatewayPids(parent, started);
      await vi.waitFor(() => expect(started.group).toBeGreaterThan(0));
      captureCliTree(parent);
      parent.stdin!.write("go\n");
      const kept = await pids;
      expect(kept[0]).toBe(started.group);
      await expect(killCliTree(parent, 80)).resolves.toBe(true);
      expect(kept.map(alive)).toEqual([true, true]);
    } finally {
      await killCliTree(parent, 0);
      if (started.group) try { process.kill(-started.group, "SIGKILL"); } catch {}
    }
  }, hostTimeout(20_000));

  it.runIf(process.platform === "linux")("leaves running a child the gateway started before its exec, even when recorded first", async () => {
    // Recorded while the gateway still looked like its launcher, the child then sits in the gateway's session.
    const parent = spawnCli(process.execPath, ["-e", `
      const c = require('node:child_process').spawn('/bin/sh', ['-c', '"$0" -e "$2" & echo $!; read go; exec env HERMES_GATEWAY_DETACHED=1 "$0" -e "$1" gateway run', process.execPath, ${JSON.stringify(GATEWAY)}, ${JSON.stringify(IDLE)}], {
        detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      process.stdout.write(c.pid + ' ');
      process.stdin.once('data', () => c.stdin.write('go\\n'));
      c.stdout.pipe(process.stdout);
      ${IDLE};
    `], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    parent.stdout!.on("data", (chunk) => { output += String(chunk); });
    const pids = () => output.trim().split(/\s+/).filter(Boolean).map(Number);
    try {
      await vi.waitFor(() => expect(pids()).toHaveLength(2), 5_000);
      captureCliTree(parent);
      parent.stdin!.write("go\n");
      await vi.waitFor(() => expect(pids()).toHaveLength(4), 5_000);
      const [gateway, early, reported, late] = pids();
      expect(reported).toBe(gateway);
      await expect(killCliTree(parent, 80)).resolves.toBe(true);
      expect([gateway, early, late].map(alive)).toEqual([true, true, true]);
    } finally {
      await killCliTree(parent, 0);
      if (pids()[0]) try { process.kill(-pids()[0], "SIGKILL"); } catch {}
    }
  }, 20_000);

  it.skipIf(process.platform === "win32")("escalates ignored TERM and shares concurrent stop attempts", async () => {
    const child = spawnCli(process.execPath, ["-e", STUBBORN], { stdio: ["pipe", "pipe", "pipe"] });
    try {
      await reportedPid(child.stdout);
      const started = Date.now();
      const stopped = killCliTree(child, 80);
      expect(killCliTree(child, 80)).toBe(stopped);
      await expect(stopped).resolves.toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(75);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(child.signalCode).toBe("SIGKILL");
      expect(alive(child.pid!)).toBe(false);
      expect(killCliTree(child)).toBe(stopped);
    } finally {
      await killCliTree(child, 0);
    }
  });

  it.skipIf(process.platform === "win32").each([false, true])("waits for stubborn same-group helpers when the root exits first (already exited: %s)", async (exitFirst) => {
    const parent = spawnCli(process.execPath, ["-e", `
      const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(STUBBORN)}], { stdio: ['ignore', 'pipe', 'ignore'] });
      c.stdout.once('data', (pid) => { process.stdout.write(pid); ${exitFirst ? "process.exit(0);" : ""} });
      ${IDLE};
    `], { stdio: ["pipe", "pipe", "pipe"] });
    const rootClosed = once(parent, "close");
    let helper = 0;
    try {
      helper = await reportedPid(parent.stdout);
      if (exitFirst) await rootClosed;
      expect(alive(helper)).toBe(true);
      await expect(killCliTree(parent, 80)).resolves.toBe(true);
      expect(alive(helper)).toBe(false);
      expect(parent.exitCode !== null || parent.signalCode !== null).toBe(true);
    } finally {
      await killCliTree(parent, 0);
      if (helper && alive(helper)) process.kill(helper, "SIGKILL");
    }
  });

  it.skipIf(process.platform === "win32")("sees an exit that a blocked event loop has not read by the deadline", async () => {
    const child = spawnCli(process.execPath, ["-e", `process.on('SIGTERM', () => {}); process.stdin.on('data', () => process.exit(0)); console.log(process.pid); ${IDLE}`], { stdio: ["pipe", "pipe", "pipe"] });
    await reportedPid(child.stdout);
    const kill = process.kill.bind(process);
    // The SIGKILL is held back; instead a callback before the next timers phase lets the child exit while it blocks past the deadline.
    const signals = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== -child.pid! || signal !== "SIGKILL") return kill(pid, signal);
      setImmediate(() => {
        child.stdin.write("exit\n");
        const until = Date.now() + 1_100;
        while (Date.now() < until);
      });
      return true;
    });
    try {
      await expect(killCliTree(child, 50)).resolves.toBe(true);
      expect(child.exitCode).toBe(0);
    } finally {
      signals.mockRestore();
      await killCliTree(child, 0);
    }
  }, 20_000);

  it.skipIf(process.platform === "win32")("does not signal an unowned process group or an unrelated child", async () => {
    const child = spawn(process.execPath, ["-e", STUBBORN], { stdio: ["ignore", "pipe", "ignore"] });
    const unrelated = spawnCli(process.execPath, ["-e", STUBBORN], { stdio: ["pipe", "pipe", "pipe"] });
    const signals = vi.spyOn(process, "kill");
    try {
      await Promise.all([reportedPid(child.stdout!), reportedPid(unrelated.stdout)]);
      await expect(killCliTree(child, 80)).resolves.toBe(true);
      expect(signals.mock.calls.some(([pid]) => Number(pid) < 0)).toBe(false);
      expect(alive(unrelated.pid!)).toBe(true);
      expect(alive(process.pid)).toBe(true);
    } finally {
      signals.mockRestore();
      await Promise.all([killCliTree(child, 0), killCliTree(unrelated, 0)]);
    }
  });

  it.skipIf(process.platform === "win32")("returns false after bounded failed signaling and permits a retry", async () => {
    const child = spawnCli(process.execPath, ["-e", STUBBORN], { stdio: ["pipe", "pipe", "pipe"] });
    await reportedPid(child.stdout);
    const kill = process.kill.bind(process);
    const signals = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === -child.pid! && signal !== 0) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return kill(pid, signal);
    });
    const direct = vi.spyOn(child, "kill").mockReturnValue(false);
    try {
      const started = Date.now();
      await expect(killCliTree(child, 30)).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(alive(child.pid!)).toBe(true);
      expect(direct.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    } finally {
      signals.mockRestore();
      direct.mockRestore();
      await expect(killCliTree(child, 0)).resolves.toBe(true);
    }
  });
});

it.runIf(process.platform === "win32")("stops a captured worker after its parent exits without touching a sibling CLI", async () => {
  const unrelated = spawnCli(process.execPath, ["-e", IDLE], { stdio: ["pipe", "pipe", "pipe"] });
  const parent = spawnCli(process.execPath, ["-e", `
    // Node puts a non-detached child in a job that ends it with its parent; a native CLI's worker outlives its parent.
    const worker = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", detached: true });
    console.log(worker.pid);
    process.stdin.once("data", () => process.exit(0));
  `], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const pid = await reportedPid(parent.stdout);
    await captureWindowsChildren(parent);
    // A slow PowerShell start outlasts the interrupt's wait; the parent must still be there when the snapshot is taken.
    await windowsCaptureSettled(parent);
    const closed = once(parent, "close");
    parent.stdin.write("interrupt\n");
    await closed;
    expect(alive(pid)).toBe(true);
    await expect(killCliTree(parent, 10000)).resolves.toBe(true);
    expect(alive(pid)).toBe(false);
    expect(alive(unrelated.pid!)).toBe(true);
  } finally {
    await Promise.all([killCliTree(parent), killCliTree(unrelated)]);
  }
}, 120_000);
