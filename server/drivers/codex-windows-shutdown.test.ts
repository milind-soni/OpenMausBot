// A server that closes while PowerShell never answers still ends a working Codex before its own deadline: nothing else
// would. The real shutdown and driver run against the fake CLI; only the Windows tools' answers are made up.
import { describe, expect, it, vi } from "vitest";

const tools = vi.hoisted(() => ({ snapshots: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((file: string, ...rest: unknown[]) => {
    if (file.endsWith("powershell.exe")) { tools.snapshots += 1; return {}; }
    if (file === "taskkill") { (rest.at(-1) as (error: Error) => void)(new Error("no taskkill here")); return {}; }
    return (real.execFile as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof real.execFile;
  return { ...real, execFile };
});

import { createGracefulShutdown } from "../graceful-shutdown.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";

/** What server/index.ts gives the engines after a crash, less than a normal shutdown does. */
const CRASH_LIMIT_MS = 5_000;

const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("closing the server on Windows with a slow PowerShell", () => {
  const fx = useCodexTurns();

  it.each([["with nothing stopped yet", false], ["while a person's Stop is already waiting", true]])("ends Codex within either deadline, %s", async (_name, stopFirst) => {
    tools.snapshots = 0;
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-closing", text: "one" });
    await fx.recorder.until((event) => event.type === "request.opened");
    const pid = fx.instance.adapter.enginePid!("t-closing")!;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      if (stopFirst) void fx.instance.adapter.interruptTurn("t-closing");
      let aliveAtExit: boolean | undefined;
      const startedAt = performance.now();
      await new Promise<void>((resolve) => {
        createGracefulShutdown({ cleanup: [() => fx.instance.dispose()], exit: () => { aliveAtExit = running(pid); resolve(); } })();
      });
      expect(tools.snapshots).toBe(1);
      expect(aliveAtExit).toBe(false);
      expect(performance.now() - startedAt).toBeLessThan(CRASH_LIMIT_MS);
    } finally {
      Object.defineProperty(process, "platform", platform);
      if (running(pid)) process.kill(pid, "SIGKILL");
    }
  }, 30_000);
});
