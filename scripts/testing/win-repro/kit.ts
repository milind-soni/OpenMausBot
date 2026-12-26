// Temporary (experiment branch only): runs a bot's browser on Windows the way the server does and records what happens to
// its daemon, its Chrome and its ports. Nothing here asserts; every step is written down.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { agentBrowserIntegration, closeBrowserSession, prepareBrowserSessionState, setBrowserViewport } from "../../../server/browser-engine.ts";
import { BrowserRuntime, browserRuntimeEnv, type BrowserSpawnSpec } from "../../../server/browser-runtime.ts";
import { ChromeLauncher, type ChromeLauncherOptions } from "../../../server/browser/chrome/launcher.ts";
import { chromeHost, installedGoogleChrome } from "../../../server/browser/chrome/resolve.ts";
import { type ChromeEngine, RuntimeRouter } from "../../../server/browser/engines.ts";
import { openGate } from "../../../server/browser/egress/gate.ts";
import { refusalFor } from "../../../server/browser/egress/policy.ts";

const started = Date.now();
export const out = process.env.WIN_REPRO_OUT || mkdtempSync(join(tmpdir(), "win-repro-"));
mkdirSync(out, { recursive: true });

export function note(scenario: string, event: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: Number(((Date.now() - started) / 1000).toFixed(1)), scenario, event, ...data });
  appendFileSync(join(out, "log.jsonl"), `${line}\n`);
  console.log(line);
}

const ENGINES: Record<string, { url: string; sha256: string }> = {
  "0.36.0-omb.1": { url: "https://github.com/milind-soni/OpenMausBot/releases/download/browser-engine-v0.36.0-omb.1/agent-browser-win32-x64-0.36.0-omb.1.exe", sha256: "33bee834f6a6072ec8688b0914726e0262874d758f69f27e8baf7eaac6b5ed15" },
  "0.45.0": { url: "https://github.com/vercel-labs/agent-browser/releases/download/v0.45.0/agent-browser-win32-x64.exe", sha256: "191a4a04bed6fbecc0260eb0fe73f1ab3779a9595bb74e414606b4f57a0ff120" },
  "0.45.1": { url: "https://github.com/vercel-labs/agent-browser/releases/download/v0.45.1/agent-browser-win32-x64.exe", sha256: "a90d64f8b010b0fcba570b4835ccbf8e5b6ca3b0ac9bc325ecb03fa96b19fa29" },
};

/** An engine by name: "candidate" is the build of this repository's vendor workflow, the others are pinned downloads. */
export async function engine(name: string): Promise<string> {
  const directory = join(out, "engine", name);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "agent-browser.exe");
  let bytes: Buffer;
  if (name === "candidate") {
    const file = process.env.WIN_REPRO_ENGINE_FILE;
    if (!file) throw new Error("no candidate here");
    bytes = readFileSync(file);
  } else {
    const pin = ENGINES[name];
    if (!pin) throw new Error(`no engine ${name}`);
    const response = await fetch(pin.url, { redirect: "follow" });
    if (!response.ok) throw new Error(`engine download: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== pin.sha256) throw new Error(`engine checksum ${digest}`);
  }
  writeFileSync(path, bytes);
  note("setup", "engine", { name, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, version: await text(path, ["--version"]) });
  return path;
}

export function text(command: string, args: string[], env?: NodeJS.ProcessEnv, timeout = 60_000): Promise<string> {
  return new Promise((done) => {
    execFile(command, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...(env ? { env } : {}) }, (error, stdout, stderr) => done(error ? `${stdout}${stderr}${error.message}`.trim() : stdout.trim()));
  });
}

const HELPER = `using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text; using System.Threading;
static class Helper {
  delegate bool EnumProc(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc visit, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  static string NameOf(uint pid) { try { return Process.GetProcessById((int)pid).ProcessName; } catch { return "gone"; } }
  static int Windows(int ms) {
    var seen = new HashSet<string>(); var until = DateTime.UtcNow.AddMilliseconds(ms);
    while (DateTime.UtcNow < until) {
      EnumWindows(delegate (IntPtr window, IntPtr data) {
        if (!IsWindowVisible(window)) return true;
        uint pid; GetWindowThreadProcessId(window, out pid);
        var kind = new StringBuilder(256); GetClassName(window, kind, 256);
        if (seen.Add(window + " " + pid)) { var title = new StringBuilder(256); GetWindowText(window, title, 256);
          Console.WriteLine("window pid=" + pid + " " + NameOf(pid) + " class=" + kind + " title=" + title); Console.Out.Flush(); }
        return true; }, IntPtr.Zero);
      Thread.Sleep(10);
    }
    return 0;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr handle);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr handle);
  static int Main(string[] a) {
    if (a[0] == "windows") return Windows(int.Parse(a[1]));
    if (a[0] == "watch") {
      IntPtr h = OpenProcess(0x00100000 | 0x1000, false, uint.Parse(a[1]));
      if (h == IntPtr.Zero) { Console.WriteLine("gone"); return 1; }
      Console.WriteLine("watching"); Console.Out.Flush();
      WaitForSingleObject(h, 0xFFFFFFFF);
      uint code; GetExitCodeProcess(h, out code);
      Console.WriteLine("exit " + code); return 0;
    }
    if (a[0] == "next") {
      var before = new HashSet<int>(); foreach (var p in Process.GetProcessesByName(a[1])) before.Add(p.Id);
      Console.WriteLine("waiting"); Console.Out.Flush();
      var until = DateTime.UtcNow.AddMilliseconds(int.Parse(a[2]));
      while (DateTime.UtcNow < until) {
        foreach (var p in Process.GetProcessesByName(a[1])) if (!before.Contains(p.Id)) {
          IntPtr h = OpenProcess(0x0800, false, (uint)p.Id); NtSuspendProcess(h);
          Console.WriteLine("suspended " + p.Id); return 0; }
        Thread.Sleep(2);
      }
      Console.WriteLine("none came"); return 1;
    }
    int result = 0;
    for (int i = 1; i < a.Length; i++) {
      IntPtr h = OpenProcess(0x0800, false, uint.Parse(a[i]));
      if (h == IntPtr.Zero) { result = 1; continue; }
      result |= a[0] == "suspend" ? NtSuspendProcess(h) : NtResumeProcess(h);
    }
    return result;
  }
}`;
let helper = "";
export async function buildHelper(): Promise<void> {
  const source = join(out, "helper.cs");
  helper = join(out, "helper.exe");
  writeFileSync(source, HELPER);
  const csc = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const said = await text(csc, ["/nologo", `/out:${helper}`, source]);
  note("setup", "helper", { built: existsSync(helper), said: said.slice(0, 300) });
}
/** Writes down every window that becomes visible until the returned function is called. */
export function watchWindows(name: string): () => void {
  const watcher = spawn(helper, ["windows", "900000"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  watcher.stdout.on("data", (chunk: Buffer) => { for (const line of String(chunk).trim().split(/\r?\n/)) note(name, "visible window", { line }); });
  return () => { watcher.kill(); };
}
/** Suspends the next process of this name the moment it starts; resolves with its pid once the watch is on and one came. */
export async function suspendNext(name: string, ms: number): Promise<{ caught: Promise<number> }> {
  const watcher = spawn(helper, ["next", name, String(ms)], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let said = "";
  watcher.stdout.on("data", (chunk: Buffer) => { said += String(chunk); });
  const caught = new Promise<number>((done) => { watcher.on("close", () => done(Number(/suspended (\d+)/.exec(said)?.[1] ?? 0))); });
  while (!said.includes("waiting")) await sleep(20);
  return { caught };
}
export const suspend = (pids: number[]) => text(helper, ["suspend", ...pids.map(String)]);
export const resume = (pids: number[]) => text(helper, ["resume", ...pids.map(String)]);

export interface Proc { pid: number; ppid: number; name: string; started: string; line: string }
/** The engine's, launcher's and Chrome's processes. */
export async function processes(): Promise<Proc[]> {
  const listing = await text("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'agent-browser*' -or $_.Name -like 'chrome*' -or $_.Name -eq 'cmd.exe' } | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; started = $_.CreationDate.ToUniversalTime().ToString('o'); line = [string]$_.CommandLine } })"]);
  try { return JSON.parse(listing) as Proc[]; } catch { return []; }
}

/** Every TCP row for these local ports: who listens, and how many connections sit in which state. */
export async function ports(list: number[]): Promise<Record<string, string>> {
  const rows = (await text("netstat", ["-ano", "-p", "TCP"])).split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((row) => row[0] === "TCP");
  return Object.fromEntries(list.map((port) => {
    const mine = rows.filter((row) => row[1] === `127.0.0.1:${port}`);
    const listening = mine.find((row) => row[3] === "LISTENING");
    const states = new Map<string, number>();
    for (const row of mine) if (row[3] !== "LISTENING") states.set(row[3]!, (states.get(row[3]!) ?? 0) + 1);
    return [port, `${listening ? `LISTENING by pid ${listening[4]}` : "free"}${states.size ? ` ${[...states].map(([state, count]) => `${state}x${count}`).join(" ")}` : ""}`];
  }));
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

export interface Site { url: string; other: string; requests: string[]; close(): void }
/** Pages that stand in for what bots meet: slow answers, dialogs, busy network, short-lived frames, a blocked main thread. */
export async function site(): Promise<Site> {
  const requests: string[] = [];
  const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><input id="message"><p id="result">Waiting</p>${body}</body></html>`;
  const listeners: Server[] = [];
  let other = 0;
  const handler = (request: { url?: string; headers: Record<string, unknown> }, response: { writeHead(code: number, headers: Record<string, string>): void; end(body?: string): void }) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (!url.pathname.startsWith("/tiny")) requests.push(url.pathname + url.search);
    const html = (body: string, headers: Record<string, string> = {}) => { response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers }); response.end(body); };
    const ms = Number(url.searchParams.get("ms") ?? 0);
    if (url.pathname === "/slow") { setTimeout(() => html(page("Slow page", "")), ms); return; }
    if (url.pathname.startsWith("/tiny")) { response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }); response.end("ok"); return; }
    if (url.pathname === "/frame") return html("<!doctype html><title>frame</title><p>frame</p>");
    if (url.pathname === "/alert") return html(page("Alert page", `<button id="go" onclick="alert('hello from the page'); document.getElementById('result').textContent = 'after the alert'">Go</button>`));
    if (url.pathname === "/confirm") return html(page("Confirm page", `<button id="go" onclick="document.getElementById('result').textContent = 'answered ' + confirm('Sure?')">Go</button>`));
    if (url.pathname === "/busy") {
      return html(page("Busy page", `<script>
        const total = ${Number(url.searchParams.get("count") ?? 3000)};
        let next = 0, done = 0;
        const run = async () => { while (next < total) { const i = next++; try { await fetch('/tiny?' + i); } catch {} done++; document.getElementById('result').textContent = 'fetched ' + done; } };
        for (let i = 0; i < 12; i++) run();
      </script>`));
    }
    if (url.pathname === "/frames") {
      return html(page("Frames page", `<div id="frames"></div><script>
        const total = ${Number(url.searchParams.get("count") ?? 150)};
        const where = ${JSON.stringify(`http://localhost:${other}/frame`)};
        (async () => { for (let i = 0; i < total; i++) {
          const frame = document.createElement('iframe'); frame.src = where + '?' + i; document.getElementById('frames').append(frame);
          const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'])));
          await new Promise((done) => setTimeout(done, 5 + (i % 12) * 8));
          frame.remove(); worker.terminate();
          document.getElementById('result').textContent = 'frames ' + (i + 1);
        } })();
      </script>`));
    }
    if (url.pathname === "/blocked") {
      return html(page("Blocked page", `<script>setTimeout(() => { const end = Date.now() + ${ms}; while (Date.now() < end); document.getElementById('result').textContent = 'free again'; }, 1500);</script>`));
    }
    if (url.pathname === "/signin") return html(page("Signed in", "<script>localStorage.setItem('login', 'kept')</script>"), { "Set-Cookie": "login=kept; Max-Age=86400; Path=/" });
    if (url.pathname === "/who") return html(page("Who", `<p id="who">cookie:${String(request.headers.cookie ?? "none")}</p><script>document.getElementById('result').textContent = 'storage:' + localStorage.getItem('login')</script>`));
    return html(page("Fixture home", `<p>path ${url.pathname}</p>`));
  };
  for (let i = 0; i < 2; i++) {
    const server = createServer(handler as never);
    await new Promise<void>((done) => server.listen(0, i ? "localhost" : "127.0.0.1", done));
    listeners.push(server);
    if (i) other = (server.address() as AddressInfo).port;
  }
  const main = (listeners[0]!.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${main}`, other: `http://localhost:${other}`, requests, close: () => { for (const server of listeners) { server.closeAllConnections(); server.close(); } } };
}

export interface Shared { engine: string; launcher: ChromeLauncher; gatePort: number; chrome: string; close(): Promise<void> }
export async function shared(enginePath: string, launcherOptions: Partial<ChromeLauncherOptions> = {}): Promise<Shared> {
  const dataDir = mkdtempSync(join(tmpdir(), "win-repro-data-"));
  const chrome = process.env.OMB_CHROME_PATH || installedGoogleChrome(chromeHost({ dataDir, env: process.env }));
  if (!chrome) throw new Error("no Chrome here");
  const launcher = new ChromeLauncher({ dataDir, env: { ...process.env, OMB_CHROME_PATH: chrome }, log: (line) => note("setup", "launcher", { line }), ...launcherOptions });
  launcher.env();
  await launcher.prepare();
  const gate = await openGate({ decide: (target, addresses) => refusalFor(target, addresses, { host: "desktop", ownPort: () => false, botPort: async () => false, localNetwork: true, allowed: () => false }) });
  note("setup", "chrome", { chrome, launcher: basename(launcher.path) });
  return { engine: enginePath, launcher, gatePort: gate.port, chrome, close: () => gate.close() };
}

export interface Answer { ms: number; ok: boolean; text: string }

export class Bot {
  readonly session: string;
  readonly sockets: string;
  readonly temp: string;
  spec: BrowserSpawnSpec;
  runtime: BrowserRuntime;
  readonly name: string;
  readonly persistent: boolean;
  private readonly encryptionKey = randomBytes(32).toString("hex");
  private on: Shared;
  daemon = 0;
  tree: Proc[] = [];
  known: number[] = [];

  readonly direct: boolean;
  readonly home: string;
  /** The server's own copy of browser-engine.ts: it remembers which sessions it has prepared, and a server that starts again has not. */
  private server: Pick<typeof import("../../../server/browser-engine.ts"), "prepareBrowserSessionState" | "closeBrowserSession"> = { prepareBrowserSessionState, closeBrowserSession };

  constructor(name: string, on: Shared, options: { persistent?: boolean; direct?: boolean; home?: boolean } = {}) {
    this.name = name;
    this.on = on;
    this.persistent = options.persistent === true;
    this.direct = options.direct === true;
    this.home = options.home ? mkdtempSync(join(tmpdir(), "omb-h-")) : process.env.USERPROFILE ?? "";
    this.session = `omb-${name}-${randomBytes(3).toString("hex")}`;
    this.sockets = mkdtempSync(join(tmpdir(), "omb-s-"));
    this.temp = mkdtempSync(join(tmpdir(), "omb-t-"));
    this.spec = this.specFor(on);
    this.runtime = this.newRuntime();
  }

  private specFor(on: Shared): BrowserSpawnSpec {
    const env = { PATH: process.env.PATH ?? "", HOME: this.home, USERPROFILE: this.home, ...(this.direct ? { AGENT_BROWSER_EXECUTABLE_PATH: on.chrome } : {}) };
    const integration = agentBrowserIntegration({
      binaryPath: on.engine, session: this.session, encryptionKey: this.encryptionKey, persistent: this.persistent,
      dataDir: join(this.temp, "data"), ...(this.direct ? {} : { launcher: on.launcher.env() }), egressPort: on.gatePort, env,
    });
    return { ...integration, env: { ...integration.env, HOME: this.home, USERPROFILE: this.home, TEMP: this.temp, TMP: this.temp, AGENT_BROWSER_SOCKET_DIR: this.sockets } };
  }

  /** The app started again: a new server with this engine finds what the one before left behind. */
  async serverStartsAgain(on: Shared, sweepsFirst = false): Promise<void> {
    await this.runtime.closeAll();
    this.on = on;
    this.spec = this.specFor(on);
    this.server = await import(`../../../server/browser-engine.ts?start=${randomBytes(4).toString("hex")}`) as typeof import("../../../server/browser-engine.ts");
    this.runtime = this.newRuntime();
    note(this.name, "the server starts again", { engine: basename(dirname(on.engine)) });
    if (sweepsFirst) await this.sweep("the new server's sweep at its start", on);
    const begun = Date.now();
    await this.prepare();
    note(this.name, "a turn mounts the browser", { ms: Date.now() - begun });
  }

  /** How the server closes a browser from outside a turn: when the app quits (4 s) and in the sweep at its start (15 s). */
  async sweep(label: string, on: Shared, timeoutMs?: number): Promise<void> {
    const begun = Date.now();
    const env = browserRuntimeEnv({ AGENT_BROWSER_SESSION: this.session, AGENT_BROWSER_SOCKET_DIR: this.sockets, HOME: this.home, USERPROFILE: this.home });
    note(this.name, label, { closed: await this.server.closeBrowserSession(on.engine, env, timeoutMs), ms: Date.now() - begun });
  }

  newRuntime(): BrowserRuntime {
    return new BrowserRuntime({
      ...(this.direct ? {} : { launch: this.on.launcher }),
      applyViewport: (value, size) => setBrowserViewport(value.command, value.env, size),
      closeBrowser: (session, value) => this.server.closeBrowserSession(value.command, browserRuntimeEnv({ ...value.env, AGENT_BROWSER_SESSION: session })),
    });
  }

  /** What a turn does before it mounts the browser. */
  prepare(): Promise<void> {
    return this.server.prepareBrowserSessionState(this.on.engine, this.session, { env: this.spec.env, persistent: this.persistent });
  }

  async call(tool: string, args: Record<string, unknown> = {}, label = tool): Promise<Answer> {
    const begun = Date.now();
    let answer: Answer;
    let preparedMs = 0;
    try {
      // The server's route for a bot's browser call (/api/internal/browser/mcp) prepares the session twice before every call.
      await this.prepare();
      await this.prepare();
      preparedMs = Date.now() - begun;
      const router = new RuntimeRouter(this.runtime, {} as ChromeEngine);
      const result = await router.agentRpc(this.session, this.spec, "tools/call", { name: tool === "restart_browser" ? tool : `agent_browser_${tool}`, arguments: args }) as { isError?: boolean; content?: Array<{ text?: string }> };
      answer = { ms: Date.now() - begun, ok: result?.isError !== true, text: (result?.content ?? []).map((part) => part.text ?? "").join(" | ") };
    } catch (error) {
      answer = { ms: Date.now() - begun, ok: false, text: `threw: ${error instanceof Error ? error.message : String(error)}` };
    }
    note(this.name, label, { ms: answer.ms, ...(preparedMs > 50 ? { preparedMs } : {}), ok: answer.ok, text: answer.text.replace(/\s+/g, " ").slice(0, 420) });
    return answer;
  }

  /** The engine's own command, as the browser panel and the server's checks run it. */
  async cli(args: string[], label = args.join(" "), timeout = 90_000): Promise<Answer> {
    const begun = Date.now();
    const env = browserRuntimeEnv({ ...this.spec.env, AGENT_BROWSER_SESSION: this.session });
    const answer = await new Promise<Answer>((done) => {
      execFile(this.on.engine, [...args, "--json", "--no-webmcp"], { env, encoding: "utf8", timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        done({ ms: Date.now() - begun, ok: !error, text: `${stdout}${stderr}` || (error?.message ?? "") });
      });
    });
    note(this.name, `cli ${label}`, { ms: answer.ms, ok: answer.ok, text: answer.text.replace(/\s+/g, " ").slice(0, 420) });
    return answer;
  }

  files(): Record<string, string | null> {
    return Object.fromEntries(["pid", "port", "stream", "version"].map((kind) => {
      try { return [kind, readFileSync(join(this.sockets, `${this.session}.${kind}`), "utf8").trim()]; } catch { return [kind, null]; }
    }));
  }

  /** What Chrome itself says it has open, past the engine. */
  async peek(label: string): Promise<void> {
    const found: unknown[] = [];
    for (const name of this.profiles()) {
      try {
        const port = readFileSync(join(this.temp, name, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0];
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) })).json() as Array<{ type: string; url: string; title: string }>;
        found.push({ port, targets: list.map((target) => `${target.type} ${target.url} "${target.title}"`) });
      } catch (error) { found.push(String(error)); }
    }
    note(this.name, `Chrome says ${label}`, { found });
  }

  profiles(): string[] {
    try { return readdirSync(this.temp).filter((name) => name.startsWith("agent-browser-chrome-")); } catch { return []; }
  }

  /** Remembers this browser's daemon, launcher and Chrome, and reports how the daemon ends. */
  async record(label: string): Promise<void> {
    const files = this.files();
    const daemon = Number(files.pid);
    const list = await processes();
    const below = (pid: number): Proc[] => list.filter((entry) => entry.ppid === pid).flatMap((entry) => [entry, ...below(entry.pid)]);
    this.tree = [...list.filter((entry) => entry.pid === daemon), ...below(daemon)];
    this.known = [...new Set([...this.known, ...[files.port, files.stream].map(Number).filter((port) => port > 0)])];
    if (daemon && daemon !== this.daemon) {
      this.daemon = daemon;
      const watcher = spawn(helper, ["watch", String(daemon)], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      watcher.stdout.on("data", (chunk: Buffer) => note(this.name, "daemon watch", { pid: daemon, said: String(chunk).trim() }));
      watcher.unref();
    }
    note(this.name, label, { files, tree: this.tree.map((entry) => `${entry.pid}<${entry.ppid} ${entry.name}${/--type=(\S+)/.exec(entry.line)?.[1] ? ` ${/--type=(\S+)/.exec(entry.line)![1]}` : ""}`), ports: await ports(this.known), profiles: this.profiles().length });
  }

  chrome(): Proc | undefined {
    return this.tree.find((entry) => entry.name.toLowerCase() === win32.basename(this.on.chrome).toLowerCase() && !entry.line.includes("--type="));
  }

  /** Which of the remembered processes still run, and who holds this browser's ports. */
  async survey(label: string): Promise<void> {
    const files = this.files();
    const left = this.tree.filter((entry) => alive(entry.pid));
    const list = await processes();
    const chromes = list.filter((entry) => entry.line.includes(this.temp) && !entry.line.includes("--type=") && !/^agent-browser/i.test(entry.name));
    note(this.name, label, {
      files, daemonAlive: this.daemon ? alive(this.daemon) : null, filePidAlive: Number(files.pid) ? alive(Number(files.pid)) : null,
      survivors: left.filter((entry) => !entry.line.includes("--type=")).map((entry) => `${entry.pid} ${entry.name}`), survivorCount: left.length,
      chromes: chromes.map((entry) => `${entry.pid}<${entry.ppid}${list.some((parent) => parent.pid === entry.ppid) ? "" : " (parent gone)"} ${entry.name}`),
      ports: await ports([...new Set([...this.known, ...[files.port, files.stream].map(Number).filter((port) => port > 0)])]), profiles: this.profiles().length,
    });
  }

  async end(): Promise<void> {
    const closed = await closeBrowserSession(this.on.engine, browserRuntimeEnv({ ...this.spec.env, AGENT_BROWSER_SESSION: this.session })).catch((error: unknown) => String(error));
    await this.runtime.closeAll().catch(() => undefined);
    // Whatever a scenario left running must not reach the next one.
    for (const entry of (await processes()).filter((row) => row.line.includes(this.temp))) await text("taskkill", ["/PID", String(entry.pid), "/T", "/F"]);
    note(this.name, "end", { closed });
  }
}

/** One scenario with its own time limit; a failure is written down and the next one still runs. */
export async function scenario(name: string, limitMs: number, run: () => Promise<void>): Promise<void> {
  const begun = Date.now();
  let over = false;
  note(name, "begin");
  await Promise.race([
    run().catch((error: unknown) => note(name, "failed", { error: error instanceof Error ? error.stack?.slice(0, 600) : String(error) })),
    sleep(limitMs, undefined, { ref: false }).then(() => { if (!over) note(name, "time limit", { limitMs }); }),
  ]);
  over = true;
  note(name, "done", { ms: Date.now() - begun });
}
