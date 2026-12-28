// Teardown primitives for suites that spawn a real process against a throwaway home.
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface WaitForExitOptions {
  /** Sent immediately. Omit for a child the caller has already signalled. */
  signal?: NodeJS.Signals;
  /** How long the polite signal gets before SIGKILL. */
  graceMs?: number;
}

/** End a child and wait for `close`: kill() does not wait, and deleting its home mid-write fails on
 * Linux with EACCES/ENOTEMPTY. A SIGKILL after `graceMs` is not an exit either. */
export function waitForExit(
  child: ChildProcess | undefined,
  options: WaitForExitOptions | number = {},
): Promise<void> {
  const { signal, graceMs = 5_000 } = typeof options === "number" ? { graceMs: options } : options;

  return new Promise<void>((resolve) => {
    // A process killed by a signal reports it in signalCode and leaves exitCode null.
    if (!child || child.exitCode !== null || child.signalCode !== null) return void pidLetGo(child?.pid).then(resolve);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (timer) clearTimeout(timer);
      void pidLetGo(child.pid).then(resolve);
    };
    child.on("close", done);

    if (signal) {
      try {
        child.kill(signal);
      } catch {}
    }

    timer = setTimeout(() => {
      child.kill("SIGKILL");
      timer = setTimeout(done, 2_000);
      timer.unref?.();
    }, graceMs);
    timer.unref?.();
  });
}

/** Windows goes on answering for an exited process while anything still holds a handle to it. A server started on the
 * same data folder then asks the process list whether its lease's owner runs, and refuses the folder when a busy machine
 * does not answer in time. */
async function pidLetGo(pid: number | undefined): Promise<void> {
  if (process.platform !== "win32" || !pid) return;
  for (let tries = 0; tries < 250; tries += 1, await sleep(20)) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
}

/** A just-killed child lets go of its files a beat later, and rmSync's maxRetries misses EACCES/EPERM on
 * the directory itself: retry briefly, then warn and leave it. */
export async function removeTempDir(dir: string): Promise<void> {
  closeRuntimeStores(dir);
  let lastError: unknown = new Error("it is still there");
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      // Node 24.22 on Linux also returns, without an error, when a file inside vanished under it, and leaves the rest.
      if (!existsSync(dir)) return;
    } catch (error) {
      lastError = error;
      // A read-only folder inside (a published engine release) blocks removal of what it holds.
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" && (code === "EACCES" || code === "ENOTEMPTY")) openFolders(dir);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // Written straight to stderr: a caller that does not wait for this gets here after its test file has ended, and a
  // console line then fails the whole run as an unhandled error.
  process.stderr.write(`test cleanup could not remove ${dir}: ${lastError instanceof Error ? lastError.message : String(lastError)}\n`);
}

/** The runtime stores (server/runtime/store.ts) this test file opened in `dir`. */
function closeRuntimeStores(dir: string): void {
  const stores = (globalThis as { ombRuntimeStores?: Map<string, { isOpen: boolean; close(): void }> }).ombRuntimeStores;
  for (const [path, db] of stores ?? []) {
    if (!path.startsWith(dir + sep)) continue;
    stores!.delete(path);
    if (db.isOpen) db.close();
  }
}

function openFolders(dir: string): void {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) openFolders(join(dir, entry.name));
  } catch {}
}
