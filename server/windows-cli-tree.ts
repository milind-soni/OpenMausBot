import { execFile, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

interface Identity { pid: number; started: string }
interface Row extends Identity { parent: number }

// PowerShell and its process query can take several seconds to start on a busy PC. An interrupt waits only this long for
// the snapshot; the snapshot itself may go on, and every stop waits for it (windowsCaptureSettled) before it ends the CLI.
// A closing server has no such time: past its own deadline (graceful-shutdown.ts, or a crash's 5 s) nothing ends the CLI, so
// there the snapshot too gets only CAPTURE_WAIT_MS.
const CAPTURE_WAIT_MS = 3_000;
const SNAPSHOT_TIMEOUT_MS = 10_000;

interface Capture { startedAt: number; taken: Promise<Identity[] | null>; giveUp(): void }
const captures = new WeakMap<ChildProcess, Capture>();
const powershell = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function run(script: string, env: NodeJS.ProcessEnv, timeout: number): Promise<string | null> {
  return new Promise(resolve => {
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true, timeout,
    }, (error, stdout) => resolve(error ? null : stdout.trim()));
  });
}

const snapshot = `
$ErrorActionPreference = 'Stop'
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)) {
  if ($p.CreationDate) {
    Write-Output "$($p.ProcessId) $($p.ParentProcessId) $($p.CreationDate.ToUniversalTime().Ticks)"
  }
}`;

// .NET ticks (100 ns since 0001-01-01 UTC), the unit of the snapshot's creation times.
const ticksAt = (ms: number) => BigInt(ms) * 10_000n + 621_355_968_000_000_000n;

/** notAfter: when the capture began. Node still held the root's handle then, so its PID could not have been reused yet,
 * and a root created later is a different process that took the PID. */
export function windowsChildren(output: string, root: number, owner: number, notAfter?: bigint): Identity[] | null {
  const rows = new Map<number, Row>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\d+) (\d+) (\d{18})$/.exec(line);
    if (!match) return null;
    const pid = Number(match[1]);
    if (rows.has(pid)) return null;
    rows.set(pid, { pid, parent: Number(match[2]), started: match[3]! });
  }
  const first = rows.get(root);
  if (!first || first.parent !== owner) return null;
  if (notAfter !== undefined && BigInt(first.started) > notAfter) return null;
  const tree = [first];
  rows.delete(root);
  rows.delete(owner);
  for (const parent of tree) {
    for (const row of rows.values()) {
      if (row.pid <= 1 || row.parent !== parent.pid || row.started < parent.started) continue;
      tree.push(row);
      rows.delete(row.pid);
    }
  }
  return tree.slice(1).reverse();
}

/** Starts the snapshot of a CLI's workers; returns once it is taken, or after CAPTURE_WAIT_MS with it still under way. */
export async function captureWindowsChildren(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (!captures.has(child)) {
    const pid = child.pid;
    const asked = ticksAt(Date.now());
    let giveUp!: () => void;
    const givenUp = new Promise<null>(resolve => { giveUp = () => resolve(null); });
    const taken = run(snapshot, {}, SNAPSHOT_TIMEOUT_MS).then(output =>
      output ? windowsChildren(output, pid, process.pid, asked) : null,
    ).catch(() => null);
    captures.set(child, { startedAt: performance.now(), taken: Promise.race([taken, givenUp]), giveUp });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([captures.get(child)!.taken, new Promise<void>(resolve => { timer = setTimeout(resolve, CAPTURE_WAIT_MS); })]);
  clearTimeout(timer);
}

export function hasWindowsCapture(child: ChildProcess): boolean {
  return captures.has(child);
}

/** Settles once the snapshot already started for this child, if any, has finished. Once `closing` is aborted, also while
 * this waits, a snapshot older than CAPTURE_WAIT_MS is given up and the CLI is stopped without it. */
export async function windowsCaptureSettled(child: ChildProcess, closing?: AbortSignal): Promise<void> {
  const capture = captures.get(child);
  if (!capture) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hurry = () => { timer = setTimeout(capture.giveUp, Math.max(0, capture.startedAt + CAPTURE_WAIT_MS - performance.now())); };
  if (closing?.aborted) hurry();
  else closing?.addEventListener("abort", hurry, { once: true });
  try { await capture.taken; }
  finally {
    clearTimeout(timer);
    closing?.removeEventListener("abort", hurry);
  }
}

// Security invariant: retain an open process handle while comparing creation times and stopping it.
// A saved PID alone can name an unrelated process by the time the protocol interrupt returns.
const stopCaptured = `
$ErrorActionPreference = 'Stop'
foreach ($entry in $env:OMB_CAPTURED_WORKERS.Split(' ')) {
  $number, $started = $entry.Split('=')
  try { $worker = [System.Diagnostics.Process]::GetProcessById([int]$number) }
  catch [System.ArgumentException] { continue }
  try {
    $null = $worker.Handle
    if ($worker.HasExited) { continue }
    $row = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $worker.Id)
    if ($worker.HasExited) { continue }
    if (!$row.CreationDate) { exit 1 }
    if ($row.CreationDate.ToUniversalTime().Ticks.ToString() -ne $started) { continue }
    $worker.Kill()
    $worker.WaitForExit()
  } finally { $worker.Dispose() }
}
Write-Output 'stopped'`;

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Without a snapshot there is nothing verified to stop, so the root's own stop result stands. */
export async function stopCapturedWindowsChildren(child: ChildProcess, timeout = 10_000): Promise<boolean> {
  const capture = captures.get(child);
  if (!capture) return true;
  const tree = (await capture.taken)?.filter(row => running(row.pid));
  if (!tree?.length) return true;
  const ids = tree.map(row => row.pid + "=" + row.started).join(" ");
  if (ids.length > 24000) return false;
  return run(stopCaptured, { OMB_CAPTURED_WORKERS: ids }, timeout).then(result => result === "stopped", () => false);
}
