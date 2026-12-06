// agent-browser runs AGENT_BROWSER_EXECUTABLE_PATH with its own arguments. It splits AGENT_BROWSER_ARGS at commas (0.37),
// which cut the user agent at "(KHTML,", so the identity flags ride a generated launcher instead: a shell script that execs
// Chrome (same process, same pid), or on Windows a batch file, which Rust's Command runs through cmd.exe.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { writeFileAtomic } from "../../atomic.ts";
import { credentialStoreFlags } from "../egress/gate.ts";

export interface Screen { width: number; height: number }

export interface LauncherSettings {
  chrome: string;
  userAgent: string;
  screen: Screen;
  /** Absent: Chrome takes the language from the system, as it does headed. */
  language?: string;
  timeZone?: string;
  /** macOS: Chrome with any HOME but the person's own asks, in a dialog on their screen, for a keychain it cannot find. */
  home?: string;
  /** Every Chrome this launcher starts runs in this box (a Team Cloud's), with only the profile it was started on. */
  box?: LauncherBox;
  /** A Cloud home's browsers' cgroup (browser/memory-cgroup.ts): Chrome joins it before it starts, so all of its processes
   * are born under the kernel's memory limit. A failed join leaves Chrome where it was. */
  memoryGroup?: string;
}

/** bubblewrap's options for a browser's box, before `--` and without the profile, which the launcher binds per start. */
export interface LauncherBox {
  bwrap: string;
  options: string[];
  /** The seccomp filter, read on LAUNCHER_SECCOMP_FD; bubblewrap closes that descriptor before Chrome runs. */
  seccomp: string | null;
}

/** agent-browser hands Chrome only stdio (it speaks to it over a port), so 9 is free for the filter. */
export const LAUNCHER_SECCOMP_FD = 9;

/** Headless Chrome 152–156 still keeps a renderer for its WebUI omnibox popups and reload button, which it never shows.
 * agent-browser 0.37 passes --disable-features=Translate and Chrome keeps only the last value of a switch, so Translate
 * stays in the list; agent-browser splits AGENT_BROWSER_ARGS at commas, so only the launcher can pass a list. */
export const HEADLESS_DISABLED_FEATURES = "--disable-features=Translate,WebUIOmniboxPopup,WebUIOmniboxAimPopup,WebUIReloadButton";

/** Last on the command line, so they win over any switch of the same name: Chrome keeps the last value of a switch. A bot's
 * Chrome never touches the person's keychain or keyring (agent-browser 0.37 passes these too). */
export function launcherFlags(settings: LauncherSettings, platform: NodeJS.Platform = process.platform): string[] {
  return [
    "--disable-blink-features=AutomationControlled",
    `--user-agent=${settings.userAgent}`,
    `--screen-info={${settings.screen.width}x${settings.screen.height}}`,
    ...(settings.language ? [`--lang=${settings.language}`] : []),
    ...credentialStoreFlags(platform),
  ];
}

export function launcherPath(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir, "browser", platform === "win32" ? "chrome-launcher.cmd" : "chrome-launcher.sh");
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Within double quotes cmd.exe still expands %…% (a batch file writes a literal % as %%); with delayed expansion off, which
 * Rust's Command sets, nothing else there is special. A quote or a line break cannot be passed at all. */
export function batchQuote(value: string): string {
  return `"${unquoted(value).replaceAll("%", "%%")}"`;
}

function unquoted(value: string): string {
  if (/["\r\n\0]/u.test(value)) throw new Error("A browser launcher argument cannot hold a quote or a line break.");
  return value;
}

/** Hides a console only the launcher's cmd.exe owns: when agent-browser has no console of its own, Windows allocates a
 * fresh one for the batch file (visible, no CREATE_NO_WINDOW), and the blank window would stay on the desktop while the
 * browser runs. GetConsoleWindow and GetConsoleProcessList live in kernel32.dll; ShowWindow in user32.dll. The process
 * list of an allocated console names only cmd.exe and this PowerShell (at most 2); a console inherited from a terminal
 * or from agent-browser itself also holds those owners, so its list is longer and nothing is hidden. PowerShell adds no
 * console of its own, and this line holds no percent for cmd.exe to expand. Each inner quote is written as \" (backslash
 * then quote): PowerShell reads a bare quote in the -Command argument as a quote toggle, so [DllImport("kernel32.dll")]
 * would arrive without its quotes and Add-Type would fail; \" survives argv parsing as one literal quote. The helper is
 * compiled once and cached in %LOCALAPPDATA%\OpenMausBot (written through a .tmp rename, so a half-written cache is
 * never loaded); only the first browser start pays for the C# compile, and a broken or unwritable cache just costs the
 * compile again. The compile goes through Add-Type -OutputAssembly, which writes the assembly file: plain
 * -MemberDefinition returns a dynamic in-memory assembly whose Location is empty, so the cache would never materialise. */
const HIDE_OWN_CONSOLE = "powershell -NoProfile -NonInteractive -Command \"$d=[Environment]::GetFolderPath('LocalApplicationData')+'\\OpenMausBot';"
  + " $t=$d+'\\HideConsole.dll';"
  + " $p=$null;"
  + " $m='[DllImport(\\\"kernel32.dll\\\")] public static extern IntPtr GetConsoleWindow();"
  + " [DllImport(\\\"kernel32.dll\\\")] public static extern uint GetConsoleProcessList(uint[] ids, uint count);"
  + " [DllImport(\\\"user32.dll\\\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);';"
  + " if (Test-Path $t) { try { $p=[Reflection.Assembly]::LoadFrom($t).GetType('M.W') } catch {} } if (-not $p) { New-Item -ItemType Directory -Force $d | Out-Null;"
  + " try { $p=Add-Type -MemberDefinition $m -Name W -Namespace M -PassThru -OutputAssembly ($t+'.tmp');"
  + " Move-Item ($t+'.tmp') $t -Force } catch { $p=Add-Type -MemberDefinition $m -Name W -Namespace M -PassThru } };"
  + " $h=$p::GetConsoleWindow();"
  + " $n=$p::GetConsoleProcessList([uint32[]]::new(32), 32);"
  + " if ($h -ne [IntPtr]::Zero -and $n -le 2) { $p::ShowWindow($h, 0) | Out-Null }\"";

export function launcherScript(settings: LauncherSettings, platform: NodeJS.Platform = process.platform): string {
  const flags = launcherFlags(settings, platform);
  if (platform === "win32") {
    // agent-browser (Rust) runs this .cmd through cmd.exe without CREATE_NO_WINDOW, so a console Windows allocates for
    // it shows on the desktop and stays there while the browser runs. HIDE_OWN_CONSOLE hides that one only, and leaves
    // a console the launcher inherited alone; Chrome's own windows are untouched. `\"` is how Windows PowerShell reads a
    // quote inside a quoted command line.
    return [
      "@echo off",
      HIDE_OWN_CONSOLE,
      `${batchQuote(settings.chrome)} %* ${flags.map(batchQuote).join(" ")}`,
      "",
    ].join("\r\n");
  }
  // $headless holds one word without spaces or patterns, so it is expanded unquoted: nothing at all when Chrome has a window.
  const chrome = `${shellQuote(settings.chrome)} "$@" ${flags.map(shellQuote).join(" ")} $headless`;
  return [
    "#!/bin/sh",
    ...(settings.memoryGroup ? [`{ echo $$ > ${shellQuote(`${settings.memoryGroup}/cgroup.procs`)}; } 2>/dev/null`] : []),
    ...(settings.home ? [`HOME=${shellQuote(settings.home)}`, "export HOME"] : []),
    ...(settings.timeZone ? [`TZ=${shellQuote(settings.timeZone)}`, "export TZ"] : []),
    "headless=",
    `for arg in "$@"; do case "$arg" in --headless|--headless=*) headless=${shellQuote(HEADLESS_DISABLED_FEATURES)} ;; esac; done`,
    ...(settings.box ? boxedLaunch(settings.box, chrome) : [`exec ${chrome}`]),
    "",
  ].join("\n");
}

/** Chrome in its box: its profile (agent-browser's --user-data-dir=) bound back read-write, and nothing else of the home
 * or the data folder; HOME is the box's private /tmp. Without a profile it still runs boxed, on a throwaway one. The shell
 * stays bubblewrap's parent rather than exec'ing it: --die-with-parent ends the box with the thread that started it, and
 * agent-browser 0.37 starts Chrome from a worker thread that ends right after. */
function boxedLaunch(box: LauncherBox, chrome: string): string[] {
  return [
    "profile=",
    'for arg in "$@"; do case "$arg" in --user-data-dir=*) profile=${arg#--user-data-dir=} ;; esac; done',
    ...(box.seccomp ? [`exec ${LAUNCHER_SECCOMP_FD}<${shellQuote(box.seccomp)} || exit 70`] : []),
    'if [ -n "$profile" ]; then',
    '  mkdir -p "$profile" || exit 70',
    `  set -- --bind "$profile" "$profile" --setenv HOME /tmp -- ${chrome}`,
    "else",
    `  set -- --setenv HOME /tmp -- ${chrome}`,
    "fi",
    `${shellQuote(box.bwrap)} ${box.options.map(shellQuote).join(" ")} "$@"`,
    "exit $?",
  ];
}

export function writeLauncher(path: string, settings: LauncherSettings, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const [, argumentsFile] = launcherFiles(path, platform);
  if (argumentsFile) {
    writeFileAtomic(argumentsFile, windowsLauncherArguments(settings), { mode: 0o600 });
    return;
  }
  writeFileAtomic(path, launcherScript(settings, platform), { mode: 0o700 });
  if (platform !== "win32") chmodSync(path, 0o700);
}

export function launcherFiles(path: string, platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" && isWindowsLauncher(basename(path)) ? [path, join(dirname(path), WINDOWS_LAUNCHER_ARGUMENTS)] : [path];
}

type Run = (file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<string>;

const run: Run = (file, args, timeoutMs, added) => new Promise((resolve, reject) => {
  const env = added ? { ...process.env, ...added } : process.env;
  execFile(file, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
});

const WINDOWS_LAUNCHER_ARGUMENTS = "chrome-launcher.args";

const WINDOWS_LAUNCHER = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

public static class ChromeLauncher {
  public static int Main() {
    try {
      string line = Environment.CommandLine;
      int end = line.Length > 0 && line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
      string passed = end > 0 ? line.Substring(end).Trim() : "";
      if (passed.Length == 0) return 0;
      string folder = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
      string[] lines = File.ReadAllLines(Path.Combine(folder, "${WINDOWS_LAUNCHER_ARGUMENTS}"), Encoding.UTF8);
      StringBuilder arguments = new StringBuilder(passed);
      for (int index = 1; index < lines.Length; index++) {
        string flag = lines[index];
        if (flag.Length == 0) continue;
        arguments.Append(" \"").Append(flag).Append('\\', flag.Length - flag.TrimEnd('\\').Length).Append('"');
      }
      ProcessStartInfo start = new ProcessStartInfo(lines[0], arguments.ToString());
      start.UseShellExecute = false;
      using (Process chrome = Process.Start(start)) {
        chrome.WaitForExit();
        return chrome.ExitCode;
      }
    } catch (Exception) {
      return 1;
    }
  }
}
`.replaceAll("\r\n", "\n").trimStart();

const BUILD_WINDOWS_LAUNCHER = "Add-Type -TypeDefinition $env:OMB_LAUNCHER_SOURCE -OutputAssembly $env:OMB_LAUNCHER_PATH -OutputType WindowsApplication";

export function windowsLauncherPath(dataDir: string): string {
  return join(dataDir, "browser", `chrome-launcher-${createHash("sha256").update(WINDOWS_LAUNCHER).digest("hex").slice(0, 12)}.exe`);
}

export function isWindowsLauncher(image: string): boolean {
  return /^chrome-launcher-[0-9a-f]{12}\.exe$/iu.test(image);
}

export function windowsLauncherArguments(settings: LauncherSettings): string {
  return [settings.chrome, ...launcherFlags(settings, "win32"), ""].map(unquoted).join("\r\n");
}

export async function buildWindowsLauncher(path: string, runCommand: Run = run): Promise<void> {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const built = join(dirname(path), `building-${process.pid}-${basename(path)}`);
  try {
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await runCommand(powershell, ["-NoProfile", "-NonInteractive", "-Command", BUILD_WINDOWS_LAUNCHER], 60_000, { OMB_LAUNCHER_SOURCE: WINDOWS_LAUNCHER, OMB_LAUNCHER_PATH: built });
    await runCommand(built, [], 15_000);
    if (!existsSync(path)) renameSync(built, path);
  } finally {
    rmSync(built, { force: true });
  }
}

const SIZE = /(\d{3,5}(?:\.\d+)?)x(\d{3,5}(?:\.\d+)?)/u;
const SERVER_SCREEN: Screen = { width: 1920, height: 1080 };
const MAC_SCREEN = `ObjC.import("AppKit"); const size = $.NSScreen.screens.objectAtIndex(0).frame.size; Math.round(size.width) + "x" + Math.round(size.height)`;
/** WPF reports the primary screen in device-independent pixels, the unit of a page's `screen.width`. F0 rounds away the
 * fractional DIPs of a scaled display (150% gives 1706.666…), which a coarse scan would otherwise read as 66667. */
const WINDOWS_SCREEN = "Add-Type -AssemblyName PresentationFramework; '{0:F0}x{1:F0}' -f [System.Windows.SystemParameters]::PrimaryScreenWidth, [System.Windows.SystemParameters]::PrimaryScreenHeight";

/** The primary display, as headed Chrome reports `screen` on it; a server has none and declares 1920×1080. */
export async function primaryScreen(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, runCommand: Run = run): Promise<Screen> {
  const parse = (output: string): Screen | null => {
    const match = SIZE.exec(output);
    return match ? { width: Math.round(Number(match[1])), height: Math.round(Number(match[2])) } : null;
  };
  const named = parse(env.OMB_BROWSER_SCREEN?.trim() ?? "");
  if (named) return named;
  try {
    if (platform === "darwin") return parse(await runCommand("osascript", ["-l", "JavaScript", "-e", MAC_SCREEN], 5_000)) ?? SERVER_SCREEN;
    if (platform === "win32") return parse(await runCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCREEN], 15_000)) ?? SERVER_SCREEN;
    if (platform === "linux" && env.DISPLAY) {
      const lines = (await runCommand("xrandr", ["--current"], 5_000)).split("\n").filter((line) => / connected /u.test(line));
      return parse(lines.find((line) => / primary /u.test(line)) ?? lines[0] ?? "") ?? SERVER_SCREEN;
    }
  } catch {}
  return SERVER_SCREEN;
}

/** Explicit OMB_BROWSER_LANG, app language, then the POSIX locale; "C" and "POSIX" name no language. */
export function browserLanguage(env: NodeJS.ProcessEnv, configured?: string): string | undefined {
  const named = env.OMB_BROWSER_LANG?.trim();
  if (named && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(named)) return named;
  const app = configured?.trim();
  if (app && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(app)) {
    try {
      const canonical = Intl.getCanonicalLocales(app)[0];
      return canonical?.toLowerCase() === "ko" ? "ko-KR" : canonical;
    } catch {}
  }
  const locale = env.LC_ALL?.trim() || env.LC_MESSAGES?.trim() || env.LANG?.trim() || "";
  if (/^(?:C|POSIX)(?:[.@].*)?$/u.test(locale)) return "en-US";
  const match = /^([a-z]{2,3})(?:_([A-Z]{2}))?(?:[.@]|$)/u.exec(locale);
  return match ? (match[2] ? `${match[1]}-${match[2]}` : match[1]) : undefined;
}

/** The languages pages are told, best first, for the person's language: "pt-BR" gives "pt-BR,pt,en-US,en", none "en-US,en".
 * As a list, never with q-values: Chrome adds those to the Accept-Language header itself, and navigator.languages would
 * otherwise list "en;q=0.9" as a language. A headless Chrome on Linux tells pages only its first language (Chrome 155),
 * so the bots' browsers are given the whole list. */
export function languageList(language: string | undefined): string {
  const first = language ?? "en-US";
  const base = first.split("-")[0]!;
  return [first, ...(base !== first ? [base] : []), ...(base === "en" ? [] : ["en-US", "en"])].join(",");
}

/** The zone the server runs in, which is also the one each turn's clock shows; Windows Chrome ignores TZ. */
export function browserTimeZone(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const zone = env.OMB_BROWSER_TIMEZONE?.trim() || (platform === "win32" ? "" : env.TZ?.trim() || "");
  return /^:?[A-Za-z0-9_+\-./]{1,64}$/u.test(zone) ? zone : undefined;
}
