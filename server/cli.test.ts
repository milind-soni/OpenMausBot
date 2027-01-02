import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyStartupPreferences, parseArgs, runAccess, runLogin, runOnboardingCommand, serverEntry, type CliOptions, verifyPhoneEndpoint } from "./cli.ts";
import { serveReadyTimeoutMs, uiDirectory } from "./headless/args.ts";
import { formatSessions, pairingBlock, qrToString, untilText } from "./cli-pairing.ts";
import { reachableAddresses } from "./lan-address.ts";
import { readAdminActivityRange } from "./admin-activity.ts";
import { SetupCancelled } from "./cli-prompts.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { startControlPlaneStub } from "./testing/control-plane-stub.ts";
import { freePortBlock } from "./testing/ports.ts";
import { cliEntry } from "./testing/server-bundle.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
/** The CLI with no network, from the bundle when the tests' servers are. `serve --tunnel`'s public address leads to the
 * tunnel's gateway, as the connector's does. No other name outside this machine exists, and looking for one takes a
 * minute of the CLI's clock and none of the test's, so what `serve` says of an address that hasn't answered in time
 * comes after the first look. */
const CLI = ["--import", `data:text/javascript,${encodeURIComponent(`const real = globalThis.fetch, now = Date.now, gateway = process.env.OMB_TUNNEL_ORIGIN_PORT;
let ahead = 0;
Date.now = () => now() + ahead;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("http://127.0.0.1:")) return real(url, init);
  if (gateway) return real("http://127.0.0.1:" + gateway + new URL(url).pathname, init);
  ahead += 60_000;
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("no such name"), { code: "ENOTFOUND" }) });
};`)}`, "--experimental-strip-types", cliEntry()];
const setup = vi.hoisted(() => ({ runSetup: vi.fn(), isSetupComplete: vi.fn(), readCliStartup: vi.fn(), saveCliStartup: vi.fn() }));
vi.mock("./cli-setup.ts", () => setup);

describe("openmausbot command line", () => {
  it("parses commands and flags, and explains mistakes", () => {
    const serve = parseArgs(["serve", "--port", "9001", "--data-dir", "/tmp/x", "--label", "cab mini", "--tailscale", "--no-pair"], {});
    // --data-dir is resolved against the platform: C:\tmp\x on Windows.
    expect(serve).toMatchObject({ command: "serve", port: 9001, dataDir: resolve("/tmp/x"), label: "cab mini", tailscale: true, pair: false });
    expect(parseArgs(["pair", "--client", "--public-url", "https://h/"], {})).toMatchObject({ command: "pair", client: true, publicUrl: "https://h" });
    expect(parseArgs(["sessions", "revoke", "abc"], {})).toMatchObject({ command: "sessions", revoke: "abc" });
    expect(parseArgs(["pair", "--client", "--ttl", "24h"], {})).toMatchObject({ command: "pair", client: true, pairTtlMs: 86_400_000 });
    expect(parseArgs(["pair", "--ttl", "2d"], {})).toEqual({ error: "--ttl must be a duration from 1m to 24h, such as 90, 90s, 5m or 2h" });
    expect(parseArgs(["pair", "--ttl", "30s"], {})).toMatchObject({ error: expect.stringContaining("from 1m to 24h") });
    expect(parseArgs(["serve", "--ttl", "1h"], {})).toEqual({ error: 'unknown argument "--ttl"' });
    expect(parseArgs(["fleet", "create", "acme", "--admin", "ada@example.test", "--member", "@acme.test", "--member", "bob@acme.test", "--cap", "40", "--memory", "1G", "--dry-run"], {})).toMatchObject({
      command: "fleet", fleetAction: "create", slug: "acme", admins: ["ada@example.test"], members: ["@acme.test", "bob@acme.test"], cap: 40, memory: "1G", dryRun: true,
    });
    expect(parseArgs(["fleet", "users", "acme", "add", "bob@acme.test", "--chat-only"], {})).toMatchObject({ command: "fleet", fleetAction: "users", slug: "acme", fleetUserAction: "add", email: "bob@acme.test", chatOnly: true });
    expect(parseArgs(["fleet", "delete", "acme", "--yes", "--keep-data"], {})).toMatchObject({ fleetAction: "delete", slug: "acme", yes: true, keepData: true });
    expect(parseArgs(["fleet", "init", "--domain", "AgentAda.cc", "--operator", "maus"], {})).toMatchObject({ fleetAction: "init", domain: "agentada.cc", operator: "maus" });
    expect(parseArgs(["fleet", "agent", "--socket", "/run/x.sock", "--group", "maus"], {})).toMatchObject({ fleetAction: "agent", socket: "/run/x.sock", group: "maus" });
    expect(parseArgs(["fleet"], {})).toMatchObject({ error: expect.stringContaining("fleet needs one of") });
    expect(parseArgs(["fleet", "create"], {})).toMatchObject({ error: "fleet create needs a workspace name" });
    expect(parseArgs(["fleet", "users", "acme"], {})).toMatchObject({ error: expect.stringContaining("add|remove") });
    expect(parseArgs(["fleet", "create", "acme", "--cap", "-5"], {})).toMatchObject({ error: expect.stringContaining("--cap") });
    expect(parseArgs([], { OMB_PORT: "8123" })).toMatchObject({ command: "start", port: 8123 });
    expect(parseArgs(["--port", "8125", "--no-open", "--local"], {})).toMatchObject({ command: "start", port: 8125, open: false, local: true });
    expect(parseArgs(["--help"], {})).toMatchObject({ command: "help" });
    expect(parseArgs(["-h"], {})).toMatchObject({ command: "help" });
    expect(parseArgs(["--local", "--tunnel"], {})).toHaveProperty("error");
    expect(parseArgs(["dance"], {})).toEqual({ error: 'unknown command "dance"' });
    expect(parseArgs(["serve", "--port"], {})).toEqual({ error: "--port needs a value" });
    expect(parseArgs(["serve", "--port", "70000"], {})).toEqual({ error: "--port must be 1-65535" });
    expect(parseArgs(["pair", "--public-url", "mini.example"], {})).toEqual({ error: "--public-url must start with https:// (or http:// on your own network)" });
    expect(parseArgs(["serve", "--bogus"], {})).toEqual({ error: 'unknown argument "--bogus"' });
    expect(parseArgs(["serve", "--tunnel"], {})).toMatchObject({ command: "serve", tunnel: true });
    expect(parseArgs(["serve", "--drain-on-stop"], {})).toMatchObject({ command: "serve", drainOnStop: true });
    expect(parseArgs(["service", "install", "--drain-on-stop"], {})).toMatchObject({ command: "service", serviceAction: "install", drainOnStop: true });
    expect(parseArgs(["setup", "--data-dir", "/tmp/cli-setup"], {})).toMatchObject({ command: "setup", dataDir: resolve("/tmp/cli-setup") });
    expect(parseArgs(["start", "--port", "8125", "--no-pair"], {})).toMatchObject({ command: "start", port: 8125, pair: false });
    expect(parseArgs(["login", "--email", "a@b.test"], {})).toMatchObject({ command: "login", email: "a@b.test" });
    expect(parseArgs(["logout"], {})).toMatchObject({ command: "logout" });
    expect(parseArgs(["browser", "install", "--with-deps"], {})).toMatchObject({ command: "browser", browserAction: "install", withDeps: true });
    expect(parseArgs(["browser", "status"], {})).toMatchObject({ command: "browser", browserAction: "status" });
    expect(parseArgs(["browser"], {})).toEqual({ error: "browser needs an action: install or status" });
    expect(parseArgs(["serve", "--tailscale", "--tunnel"], {})).toEqual({ error: "choose one of --tailscale (your tailnet) and --tunnel (a public address)" });
    expect(parseArgs(["access", "add", "her@example.test", "--chat-only"], {})).toMatchObject({ command: "access", accessAction: "add", email: "her@example.test", chatOnly: true });
    expect(parseArgs(["access", "list"], {})).toMatchObject({ command: "access", accessAction: "list" });
    expect(parseArgs(["access"], {})).toEqual({ error: "access needs one of: list, add EMAIL [--chat-only], remove EMAIL" });
    expect(parseArgs(["access", "add"], {})).toEqual({ error: "add needs a value" });
    expect(parseArgs(["service", "install", "--domain", "maus.example.com", "--port", "8799"], {})).toMatchObject({ command: "service", serviceAction: "install", domain: "maus.example.com", port: 8799 });
    expect(parseArgs(["service", "uninstall"], {})).toMatchObject({ command: "service", serviceAction: "uninstall" });
    expect(parseArgs(["service", "install", "--sentinel"], {})).toMatchObject({ command: "service", serviceAction: "install", sentinel: true });
    expect(parseArgs(["serve", "--sentinel"], {})).toEqual({ error: expect.stringContaining("--sentinel") });
    expect(parseArgs(["service"], {})).toEqual({ error: expect.stringContaining("service needs one of") });
    expect(parseArgs(["serve", "--domain", "Maus.Example.com"], {})).toMatchObject({ command: "serve", domain: "maus.example.com" });
    expect(parseArgs(["serve", "--domain", "localhost"], {})).toEqual({ error: expect.stringContaining("bare hostname") });
    expect(parseArgs(["serve", "--domain", "maus.example.com", "--tunnel"], {})).toEqual({ error: expect.stringContaining("--domain already gives") });
  });

  it("takes the phone kind non-interactively; --phone alone is a chat-only code for any phone", () => {
    expect(parseArgs(["pair", "--phone", "android"], {})).toMatchObject({ command: "pair", phone: "android" });
    expect(parseArgs(["pair", "--phone", "iOS"], {})).toMatchObject({ phone: "ios" });
    expect(parseArgs(["pair", "--phone"], {})).toMatchObject({ phone: "ios" });
    expect(parseArgs(["pair", "--chat-only"], {})).toMatchObject({ client: true });
    expect(parseArgs(["pair", "--phone", "blackberry"], {})).toEqual({ error: expect.stringContaining("blackberry") });
    expect(parseArgs(["serve", "--phone", "blackberry"], {})).toEqual({ error: expect.stringContaining("ios or android") });
    expect(parseArgs(["devices", "revoke", "a1"], {})).toMatchObject({ command: "sessions", revoke: "a1" });
    expect(parseArgs(["--version"], {})).toMatchObject({ command: "version" });
  });

  it("--public-url takes https, or http on a private network only", () => {
    expect(parseArgs(["serve", "--public-url", "https://maus.example.com"], {})).toMatchObject({ publicUrl: "https://maus.example.com" });
    expect(parseArgs(["serve", "--public-url", "http://192.168.1.20:8799"], {})).toMatchObject({ publicUrl: "http://192.168.1.20:8799" });
    expect(parseArgs(["serve", "--public-url", "http://maus.example.com"], {})).toEqual({ error: expect.stringContaining("plain http isn't encrypted") });
    expect(parseArgs(["serve", "--lan"], {})).toMatchObject({ lan: true });
    expect(parseArgs(["serve", "--lan", "--local"], {})).toEqual({ error: expect.stringContaining("--local") });
  });

  describe("the pairing block", () => {
    const now = Date.parse("2026-11-07T10:00:00");
    const link = "https://mini.example/pair#code=ABCD-EFGH-JKLM";
    const base = { code: "ABCD-EFGH-JKLM", expiresAt: now + 10 * 60_000, chatOnly: false, link, command: (name = "") => `npx openmausbot ${name}`, now };

    it("shows one code, its link to paste into the desktop app, a QR, and the phone command the way the CLI was started", () => {
      const out = pairingBlock(base);
      expect(out).toMatch(/^Pairing code {3}ABCD-EFGH-JKLM {3}works once, until .+ · everything$/m);
      expect(out).toContain(`Link           ${link}`);
      expect(out).toContain("＋ → Connect to another computer, paste the link");
      expect(out).toContain(qrToString(link));
      expect(out).toContain("For a phone (chat and approvals only)   npx openmausbot pair --phone");
      expect(out).not.toMatch(/omb_pair_|phone app:|this computer:/);
      expect(pairingBlock({ ...base, chatOnly: true })).toContain("· chat and approvals");
    });

    it("with no way in: no link and no QR, the browser on this machine, and the command that lists the ways in", () => {
      const local = "http://127.0.0.1:8799/pair#code=ABCD-EFGH-JKLM";
      const out = pairingBlock({ ...base, link: null, localLink: local });
      expect(out).toContain("reachable from this machine only");
      expect(out).toContain(`Browser on this machine     ${local}`);
      expect(out).toContain("pick a way in first: openmausbot serve --help");
      expect(out).not.toMatch(/[▀▄█]/);
      expect(pairingBlock({ ...base, link: null, localLink: "http://localhost:8080/pair#code=X", localPlace: "docker" })).toContain("Browser on the Docker host   http://localhost:8080/pair#code=X");
    });

    it("gives an Android phone the app-scheme QR, because its scanner rejects https", () => {
      const invite = `openmausbot://pair?address=https%3A%2F%2Fmini.example&token=omb_pair_${"a".repeat(43)}&name=mini`;
      const out = pairingBlock({ ...base, chatOnly: true, inviteUrl: invite, phone: "android" });
      expect(out).toContain(qrToString(invite));
      expect(out).not.toContain(qrToString(link));
      expect(out).not.toContain(invite);
      expect(pairingBlock({ ...base, inviteUrl: invite, phone: "ios" })).toContain(qrToString(link));
    });

    it("keeps a phone pairing code out of the browser when the app refuses a raw tailnet IP", () => {
      const phone = { ...base, chatOnly: true, phone: "ios" as const };
      const raw = "http://100.101.102.103:8799/pair#code=ABCD-EFGH-JKLM";
      const out = pairingBlock({ ...phone, link: raw });
      expect(out).toContain("pair the browser and use up this code");
      expect(out).toContain("npx openmausbot pair --phone");
      expect(out).toContain("--public-url");
      expect(out).not.toContain(raw);
      expect(out).not.toContain(qrToString(raw));
      const named = raw.replace("100.101.102.103", "mini.tail.ts.net");
      const ready = pairingBlock({ ...phone, link: named });
      expect(ready).toContain(qrToString(named));
      expect(ready).toContain("scan this with the MausBot app");
      expect(ready).not.toContain("your camera");
    });

    it("still gives the camera a QR for an address the phone app refuses, and says what the app needs", () => {
      const tailnetIp = "http://100.101.102.103:8799/pair#code=ABCD-EFGH-JKLM";
      const out = pairingBlock({ ...base, link: tailnetIp });
      expect(out).toContain(qrToString(tailnetIp));
      expect(out).toContain("Phone         scan with your camera to open it in the browser");
      expect(out).toContain("The MausBot app can't connect to 100.101.102.103:8799.");
      expect(out).toContain("npx openmausbot serve --lan");
      expect(pairingBlock(base)).not.toContain("can't connect");
      expect(pairingBlock({ ...base, link: "http://192.168.1.20:8799/pair#code=ABCD-EFGH-JKLM" })).not.toContain("can't connect");
    });

    it("says until when as a clock time, and tomorrow when a code outlives today", () => {
      expect(untilText(now + 10 * 60_000, now)).not.toMatch(/tomorrow|minutes/);
      expect(untilText(now + 24 * 3_600_000, now)).toMatch(/^tomorrow /);
    });
  });

  it("lists sessions as a table with relative last-seen times", () => {
    const now = Date.parse("2026-09-05T12:00:00Z"), command = (name = "") => `openmausbot ${name}`;
    const table = formatSessions([
      { id: "a1", label: "My MacBook", scopes: ["admin", "client"], lastSeenAt: now - 30_000, expiresAt: now + 86_400_000 },
      { id: "b2", label: "", scopes: ["client"], lastSeenAt: now - 3 * 3_600_000, expiresAt: now + 86_400_000 },
    ], command, now);
    expect(table).toContain("My MacBook");
    expect(table).toContain("(unnamed)");
    expect(table).toMatch(/a1\s+My MacBook\s+admin\s+just now/);
    expect(table).toMatch(/b2\s+\(unnamed\)\s+client\s+3 h ago/);
    expect(table).toContain("devices revoke <id>");
    expect(formatSessions([{ id: "c3", label: "Nightly CI", scopes: ["client"], lastSeenAt: now, expiresAt: now, token: true }], command, now)).toContain("Nightly CI (token)");
  });

  it("finds the server next to itself: bundled index.js in a package, the TypeScript source in a checkout", () => {
    const checkout = serverEntry(SERVER_DIR);
    expect(checkout.args[0]).toBe("--experimental-strip-types");
    expect(checkout.args[1]).toBe(join(SERVER_DIR, "index.ts"));
    expect(checkout.skillsDir).toBe(join(SERVER_DIR, "..", "skills"));
  });

  it("serve: starts the server, prints the pairing link, and stops on SIGTERM", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-cli-serve-"));
    const port = workerPort(21000, 9000);
    const child = spawn(process.execPath, [...CLI, "serve", "--port", String(port), "--data-dir", join(home, "data"), "--label", "cli test", "--public-url", "https://mini.example"], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, OMB_WEBHOOK_PORT: String(port + 1), OMB_BROWSER_CONNECTION: join(home, "browser-connection.json") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    try {
      const deadline = Date.now() + 60_000;
      while (!out.includes("Get a pairing code:") && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 200));
      expect(out).toContain('server "cli test"');
      expect(out).toMatch(/Reach {4}✗ https:\/\/mini\.example doesn't reach this server/);
      expect(out, "not a terminal: no code goes into a log").not.toMatch(/Pairing code {3}[A-Z2-9]{4}-/);
      expect(out).toContain(`Get a pairing code: openmausbot pair --port ${port}`);
      expect(out).not.toContain("Ctrl+C");
      const paired = spawnSync(process.execPath, [...CLI, "pair", "--port", String(port)], { cwd: join(SERVER_DIR, ".."), env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8" });
      expect(paired.stdout).toMatch(/Pairing code {3}[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4} {3}works once, until .+ · everything/);
      expect(paired.stdout).toContain("Link           https://mini.example/pair#code=");
      expect(paired.stdout).toMatch(/[▀▄█]/);
      expect(paired.stdout).toContain("The code works once the address answers.");
      const descriptor: any = await (await fetch(`http://127.0.0.1:${port}/.well-known/openmausbot/environment`)).json();
      expect(descriptor.label).toBe("cli test");
      const pairing: any = await (await fetch(`http://127.0.0.1:${port}/api/auth/pairing`)).json();
      expect(pairing.pairings.length).toBeGreaterThanOrEqual(1);
    } finally {
      child.kill("SIGTERM");
      await waitForExit(child, { signal: "SIGTERM" });
      await removeTempDir(home);
    }
    let dead = false;
    try {
      await fetch(`http://127.0.0.1:${port}/api/health`);
    } catch {
      dead = true;
    }
    expect(dead).toBe(true);
  }, 90_000);
});

describe("the UI folder serve hands the server", () => {
  it("is the bundled UI unless OMB_STATIC_DIR names another", () => {
    expect(uiDirectory("/app/dist", {})).toBe("/app/dist");
    expect(uiDirectory("/app/dist", { OMB_STATIC_DIR: "/my/ui" })).toBe("/my/ui");
    expect(uiDirectory(null, { OMB_STATIC_DIR: "/my/ui" })).toBe("/my/ui");
    expect(uiDirectory(null, {})).toBeNull();
  });
});

describe("serve --lan", () => {
  it("answers on this network's address, never as the owner to another machine, and links to that address", async () => {
    const lan = reachableAddresses().lan[0];
    const home = mkdtempSync(join(tmpdir(), "omb-cli-lan-"));
    const port = workerPort(21000, 9000);
    const child = spawn(process.execPath, [...CLI, "serve", "--lan", "--port", String(port), "--data-dir", join(home, "data")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, OMB_WEBHOOK_PORT: String(port + 1), OMB_BROWSER_CONNECTION: join(home, "browser-connection.json") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    try {
      const deadline = Date.now() + 60_000;
      while (!/Get a pairing code:|Pick a way in/.test(out) && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 200));
      if (!lan) {
        expect(out).toContain("--lan: this machine has no private network address");
        return;
      }
      expect(out).toContain(`Reach    http://${lan}:${port}   this network only, not encrypted`);
      const spoofed = await fetch(`http://${lan}:${port}/api/bots`, { headers: { host: `127.0.0.1:${port}` } });
      expect(spoofed.status, "a LAN peer that writes a loopback Host is still a stranger").toBe(403);
      const pairing: any = await (await fetch(`http://127.0.0.1:${port}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
      expect(pairing.url).toBe(`http://${lan}:${port}/pair#code=${pairing.code}`);
    } finally {
      child.kill("SIGTERM");
      await waitForExit(child, { signal: "SIGTERM" });
      await removeTempDir(home);
    }
  }, 90_000);
});

describe("terminal onboarding commands", () => {
  const inputTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const outputTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const terminal = (enabled: boolean) => {
    Object.defineProperty(process.stdin, "isTTY", { value: enabled, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: enabled, configurable: true });
  };
  afterEach(() => {
    if (inputTty) Object.defineProperty(process.stdin, "isTTY", inputTty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
    if (outputTty) Object.defineProperty(process.stdout, "isTTY", outputTty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });
  const command = (name: "setup" | "start") => parseArgs([name, "--data-dir", join(process.env.HOME!, "onboarding"), "--port", "18451"], {}) as CliOptions;
  const io = () => ({ log: vi.fn(), error: vi.fn(), ask: vi.fn() });
  const preserveEnv = () => vi.stubEnv("OMB_DATA_DIR", process.env.OMB_DATA_DIR);
  const phoneSetup = vi.fn<NonNullable<NonNullable<Parameters<typeof runOnboardingCommand>[3]>["phoneSetup"]>>();
  const running = vi.fn().mockResolvedValue(false);
  const open = vi.fn().mockResolvedValue(true);
  const prompts = {
    open: vi.fn(), close: vi.fn(), log: vi.fn(), ask: vi.fn(), secret: vi.fn(), choose: vi.fn(), confirm: vi.fn(),
    working: async <T>(_words: string, task: () => Promise<T>) => task(), outside: async <T>(task: () => Promise<T>) => task(),
  };
  const flow = { phoneSetup, running, open, prompts };
  beforeEach(() => {
    phoneSetup.mockImplementation(async (options) => ({ options }));
    running.mockResolvedValue(false);
    open.mockResolvedValue(true);
  });

  it("runs explicit setup once and explains how to start without launching a server", async () => {
    terminal(true);
    preserveEnv();
    const options = command("setup");
    const output = io();
    const serve = vi.fn();
    setup.runSetup.mockImplementation(async () => {
      expect(process.env.OMB_DATA_DIR).toBe(options.dataDir);
      return true;
    });
    expect(await runOnboardingCommand(options, output, serve, flow)).toBe(0);
    expect(setup.runSetup).toHaveBeenCalledWith({ dataDir: options.dataDir, port: options.port }, prompts);
    expect(setup.isSetupComplete).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
    expect(prompts.close).toHaveBeenCalledExactlyOnceWith(`All set. Start with: openmausbot --port 18451 --data-dir ${options.dataDir}`);
    expect(output.log).not.toHaveBeenCalled();
    expect(phoneSetup).toHaveBeenCalledOnce();
    expect(setup.saveCliStartup).toHaveBeenCalledWith(options.dataDir, { access: "local" });
  });

  it("starts after first-time setup and passes through the requested serve options", async () => {
    terminal(true);
    preserveEnv();
    const options = command("start");
    setup.isSetupComplete.mockResolvedValue(false);
    setup.runSetup.mockResolvedValue(true);
    const serve = vi.fn().mockResolvedValue(0);
    expect(await runOnboardingCommand(options, io(), serve, flow)).toBe(0);
    expect(setup.runSetup).toHaveBeenCalledOnce();
    expect(serve).toHaveBeenCalledWith({ ...options, guided: true });
  });

  it("uses completed setup without prompting even when start has no terminal", async () => {
    terminal(false);
    preserveEnv();
    setup.isSetupComplete.mockResolvedValue(true);
    setup.readCliStartup.mockReturnValue({ access: "local" });
    const serve = vi.fn().mockResolvedValue(7);
    const output = io();
    expect(await runOnboardingCommand(command("start"), output, serve, flow)).toBe(7);
    expect(setup.runSetup).not.toHaveBeenCalled();
    expect(serve).toHaveBeenCalledOnce();
    expect(output.log.mock.calls).toEqual([["\nWelcome back. Using your saved AI connection."]]);
  });

  it.each(["setup", "start"] as const)("refuses an unconfigured %s without a terminal", async (name) => {
    terminal(false);
    preserveEnv();
    setup.isSetupComplete.mockResolvedValue(false);
    const output = io();
    const serve = vi.fn();
    expect(await runOnboardingCommand(command(name), output, serve, flow)).toBe(1);
    expect(setup.runSetup).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
    expect(output.error).toHaveBeenCalledWith(expect.stringContaining("interactive terminal"));
  });

  it.each([false, new SetupCancelled()])("does not start after setup is cancelled (%s)", async (result) => {
    terminal(true);
    preserveEnv();
    setup.isSetupComplete.mockResolvedValue(false);
    if (result instanceof Error) setup.runSetup.mockRejectedValue(result);
    else setup.runSetup.mockResolvedValue(result);
    const serve = vi.fn();
    expect(await runOnboardingCommand(command("start"), io(), serve, flow)).toBe(130);
    expect(serve).not.toHaveBeenCalled();
  });

  it("persists an explicitly chosen phone route and uses it on later starts without prompts", async () => {
    terminal(true);
    preserveEnv();
    const options = command("start");
    setup.isSetupComplete.mockResolvedValue(true);
    phoneSetup.mockResolvedValue({ options: { ...options, tunnel: true, client: true }, phone: "android" });
    const serve = vi.fn().mockResolvedValue(0);
    await runOnboardingCommand(options, io(), serve, flow);
    expect(setup.saveCliStartup).toHaveBeenCalledWith(options.dataDir, { access: "tunnel", phone: "android" });
    expect(serve).toHaveBeenLastCalledWith(expect.objectContaining({ tunnel: true, phone: "android", guided: true }));
    phoneSetup.mockClear();
    setup.readCliStartup.mockReturnValue({ access: "tunnel", phone: "android" });
    await runOnboardingCommand(options, io(), serve, flow);
    expect(phoneSetup).not.toHaveBeenCalled();
    expect(serve).toHaveBeenLastCalledWith(expect.objectContaining({ tunnel: true, phone: "android" }));
  });

  it.each(["start", "setup"] as const)("keeps the provider setup but does not start if phone setup is cancelled (%s)", async (name) => {
    terminal(true);
    preserveEnv();
    setup.runSetup.mockResolvedValue(true);
    phoneSetup.mockRejectedValue(new SetupCancelled());
    const serve = vi.fn();
    expect(await runOnboardingCommand(command(name), io(), serve, flow)).toBe(130);
    expect(serve).not.toHaveBeenCalled();
    expect(setup.saveCliStartup).not.toHaveBeenCalled();
    expect(prompts.close).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(name === "setup" ? /^Setup stopped\. Your AI is saved; openmausbot setup --port 18451 / : /^Setup stopped\. Your AI is saved; openmausbot --port 18451 /));
  });

  it("reopens an already-running workspace without setup, pairing, or a second server", async () => {
    terminal(true);
    preserveEnv();
    running.mockResolvedValue(true);
    const serve = vi.fn();
    expect(await runOnboardingCommand(command("start"), io(), serve, flow)).toBe(0);
    expect(open).toHaveBeenCalledWith(18451);
    expect(setup.runSetup).not.toHaveBeenCalled();
    expect(phoneSetup).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
  });

  it("asks for a running workspace to be stopped before setup, and changes nothing", async () => {
    terminal(true);
    preserveEnv();
    running.mockResolvedValue(true);
    const output = io();
    const options = command("setup");
    expect(await runOnboardingCommand(options, output, vi.fn(), flow)).toBe(1);
    expect(output.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`openmausbot setup --port 18451 --data-dir ${options.dataDir}`));
    expect(setup.runSetup).not.toHaveBeenCalled();
    expect(phoneSetup).not.toHaveBeenCalled();
  });

  it("honors --no-pair and --no-open without saving an access choice", async () => {
    terminal(true);
    preserveEnv();
    setup.isSetupComplete.mockResolvedValue(true);
    const serve = vi.fn().mockResolvedValue(0);
    await runOnboardingCommand({ ...command("start"), pair: false, open: false }, io(), serve, flow);
    expect(phoneSetup).not.toHaveBeenCalled();
    expect(setup.saveCliStartup).not.toHaveBeenCalled();
    expect(serve).toHaveBeenCalledWith(expect.objectContaining({ pair: false, open: false }));
  });

  it("does not claim --local changed an already-running public workspace", async () => {
    terminal(true);
    preserveEnv();
    running.mockResolvedValue(true);
    const output = io();
    const serve = vi.fn();
    expect(await runOnboardingCommand({ ...command("start"), local: true }, output, serve, flow)).toBe(1);
    expect(output.error).toHaveBeenCalledWith(expect.stringContaining("current connection was not changed"));
    expect(open).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
  });

  it("does not persist a credential-bearing explicit URL even when phone setup is skipped", async () => {
    terminal(true);
    preserveEnv();
    setup.isSetupComplete.mockResolvedValue(true);
    const options = { ...command("start"), publicUrl: "https://user:secret@example.com" };
    const serve = vi.fn();
    await expect(runOnboardingCommand(options, io(), serve, flow)).rejects.toThrow("address was not saved");
    expect(setup.saveCliStartup).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
  });
});

describe("saved startup access", () => {
  const options = () => parseArgs([], {}) as CliOptions;
  it("keeps local launches local and supports a one-time local override", () => {
    expect(applyStartupPreferences(options(), { access: "local" })).toMatchObject({ tunnel: false, tailscale: false, publicUrl: undefined });
    expect(applyStartupPreferences({ ...options(), local: true }, { access: "tunnel", phone: "ios" })).toMatchObject({ tunnel: false, phone: undefined });
  });
  it("explicit route flags take priority over saved settings", () => {
    expect(applyStartupPreferences({ ...options(), tailscale: true }, { access: "tunnel" })).toMatchObject({ tailscale: true, tunnel: false });
  });
  it("refuses a saved URL that embeds a credential or points to localhost", () => {
    for (const publicUrl of ["https://localhost", "https://user:secret@example.com", "https://example.com/pair#code=secret"])
      expect(() => applyStartupPreferences(options(), { access: "public-url", publicUrl })).toThrow("not a valid HTTPS origin");
  });
});

describe("phone endpoint identity", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("checks the public endpoint matches this server without sending credentials", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ environmentId: "fixture" }))
      .mockResolvedValueOnce(Response.json({ environmentId: "fixture" }));
    vi.stubGlobal("fetch", fetcher);
    expect(await verifyPhoneEndpoint(18451, "https://maus.example.com")).toBe(true);
    expect(fetcher.mock.calls[1]![1]).toMatchObject({ redirect: "error" });
    expect(fetcher.mock.calls[1]![1]).not.toHaveProperty("headers");
  });
  it("refuses another server or unreachable origin", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ environmentId: "ours" }))
      .mockResolvedValueOnce(Response.json({ environmentId: "other" })));
    expect(await verifyPhoneEndpoint(18451, "https://maus.example.com")).toBe(false);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await verifyPhoneEndpoint(18451, "https://maus.example.com")).toBe(false);
    expect(await verifyPhoneEndpoint(18451, "https://localhost")).toBe(false);
  });
});

const exited = (child: ChildProcess) => (child.exitCode !== null ? Promise.resolve(child.exitCode) : new Promise<number | null>((done) => child.once("exit", (code) => done(code))));

describe.skipIf(process.platform === "win32")("serve --tunnel", () => {
  const cli = (args: string[], env: NodeJS.ProcessEnv) =>
    spawn(process.execPath, [...CLI, ...args], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });

  it("refuses without an account and says what to do; no local-only fallback", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-cli-tunnel-none-"));
    const port = workerPort(21000, 9000);
    const child = cli(["serve", "--tunnel", "--port", String(port), "--data-dir", join(home, "data")], { HOME: home, USERPROFILE: home });
    let err = "";
    child.stderr?.on("data", (chunk) => (err += String(chunk)));
    try {
      expect(await exited(child)).toBe(1);
      expect(err).toContain(`run openmausbot account login --port ${port} --data-dir ${join(home, "data")} first`);
      let dead = false;
      try {
        await fetch(`http://127.0.0.1:${port}/api/health`);
      } catch {
        dead = true;
      }
      expect(dead).toBe(true);
    } finally {
      await removeTempDir(home);
    }
  }, 30_000);

  it("a fleet credential in the environment serves --tunnel with no account file and no code", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-cli-fleet-"));
    const dataDir = join(home, "data");
    mkdirSync(dataDir, { recursive: true });
    const stub = await startControlPlaneStub();
    const fake = join(home, "cloudflared");
    writeFileSync(fake, "#!/bin/sh\nexec sleep 300\n", { mode: 0o755 });
    const port = await freePortBlock([0, 1, 10_000]);
    const originPort = port + 10_000;
    const fleetEnv = {
      HOME: home,
      USERPROFILE: home,
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_BROWSER_CONNECTION: join(home, "browser-connection.json"),
      OMB_CONTROL_PLANE_URL: stub.url,
      OMB_CLOUDFLARED_PATH: fake,
      OMB_TUNNEL_ORIGIN_PORT: String(originPort),
    };
    const rejected = cli(["serve", "--tunnel", "--no-pair", "--port", String(port), "--data-dir", dataDir], {
      ...fleetEnv,
      OMB_INSTALLATION_CREDENTIAL: `omb_install_${"x".repeat(22)}.${"y".repeat(43)}`,
    });
    let err = "";
    rejected.stderr?.on("data", (chunk) => (err += String(chunk)));
    expect(await exited(rejected)).toBe(1);
    expect(err).toContain("was rejected");

    const child = cli(["serve", "--tunnel", "--no-pair", "--port", String(port), "--data-dir", dataDir], {
      ...fleetEnv,
      OMB_INSTALLATION_CREDENTIAL: stub.seedInstallation("fleet box"),
    });
    let out = "";
    child.stdout?.on("data", (chunk) => (out += String(chunk)));
    child.stderr?.on("data", (chunk) => (out += String(chunk)));
    const gateway = `http://127.0.0.1:${originPort}`;
    try {
      const deadline = Date.now() + 60_000;
      while (!/^Reach /m.test(out) && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 200));
      expect(out).toContain("using the installation credential from OMB_INSTALLATION_CREDENTIAL");
      expect(out).toMatch(new RegExp(`^Reach .*${stub.endpointUrl.replace(/[.]/g, "\\.")}`, "m"));
      expect(existsSync(join(dataDir, "tunnel-account.json"))).toBe(false);
      let status = 0;
      const gatewayDeadline = Date.now() + 20_000;
      while (Date.now() < gatewayDeadline && status !== 200) {
        try {
          status = (await fetch(`${gateway}/.well-known/openmausbot/environment`)).status;
        } catch {
          status = 0;
        }
        if (status !== 200) await new Promise((r) => setTimeout(r, 250));
      }
      expect(status).toBe(200);
    } finally {
      child.kill("SIGTERM");
      await exited(child);
      await stub.close();
      await removeTempDir(home);
    }
  }, 120_000);

  it("serves at the account's public address through the gateway, where every request is remote", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-cli-tunnel-"));
    const dataDir = join(home, "data");
    mkdirSync(dataDir, { recursive: true });
    const stub = await startControlPlaneStub();
    const fake = join(home, "cloudflared");
    writeFileSync(fake, "#!/bin/sh\nexec sleep 300\n", { mode: 0o755 });
    // sign this data dir in, in-process, against the stub
    vi.stubEnv("OMB_CONTROL_PLANE_URL", stub.url);
    const quiet = { log: () => undefined, error: () => undefined, ask: async () => stub.otp };
    expect(await runLogin({ command: "login", port: 1, dataDir, tailscale: false, tunnel: false, client: false, pair: true, json: false, email: "cli@example.test" }, quiet)).toBe(0);
    vi.unstubAllEnvs();
    const port = await freePortBlock([0, 1, 10_000]);
    const originPort = port + 10_000;
    const child = cli(["serve", "--tunnel", "--port", String(port), "--data-dir", dataDir, "--label", "tunnel test"], {
      HOME: home,
      USERPROFILE: home,
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_BROWSER_CONNECTION: join(home, "browser-connection.json"),
      OMB_CONTROL_PLANE_URL: stub.url,
      OMB_CLOUDFLARED_PATH: fake,
      OMB_TUNNEL_ORIGIN_PORT: String(originPort),
    });
    let out = "";
    child.stdout?.on("data", (chunk) => (out += String(chunk)));
    child.stderr?.on("data", (chunk) => (out += String(chunk)));
    const gateway = `http://127.0.0.1:${originPort}`;
    try {
      const deadline = Date.now() + 60_000;
      while (!out.includes("Get a pairing code:") && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 200));
      expect(out).toContain('server "tunnel test"');
      expect(out).toMatch(new RegExp(`^Reach .*${stub.endpointUrl.replace(/[.]/g, "\\.")}`, "m"));
      const pairOut = spawnSync(process.execPath, [...CLI, "pair", "--port", String(port), "--data-dir", dataDir], { cwd: join(SERVER_DIR, ".."), env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8" }).stdout;
      expect(pairOut).toContain(`Link           ${stub.endpointUrl}/pair#code=`);
      expect(stub.calls).toContain("POST /v1/installations/self/endpoint");

      let descriptor: Response | null = null;
      const gatewayDeadline = Date.now() + 20_000;
      while (Date.now() < gatewayDeadline) {
        try {
          descriptor = await fetch(`${gateway}/.well-known/openmausbot/environment`);
          if (descriptor.status === 200) break;
        } catch {
          descriptor = null;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(descriptor?.status, out.match(/^tunnel:.*$/gm)?.join("\n")).toBe(200);
      // A request with no headers, which the loopback listener would take as the owner, is a stranger through the gateway.
      const stranger = await fetch(`${gateway}/api/bots`);
      expect(stranger.status).toBe(403);
      expect(((await stranger.json()) as { error: string }).error).toMatch(/through a proxy/);
      expect(await (await fetch(`${gateway}/api/health`)).json()).toEqual({ app: "openmausbot" });
      expect(typeof ((await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { pid: unknown }).pid).toBe("number");
      const match = /Pairing code {3}([A-Z2-9-]+)/.exec(pairOut);
      expect(match).toBeTruthy();
      const paired = await fetch(`${gateway}/api/auth/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
        body: JSON.stringify({ code: match?.[1] ?? "", label: "phone" }),
      });
      expect(paired.status).toBe(200);
      const { token } = (await paired.json()) as { token: string };
      const mine = await fetch(`${gateway}/api/auth/session`, { headers: { authorization: `Bearer ${token}` } });
      expect(mine.status).toBe(200);
    } finally {
      child.kill("SIGTERM");
      await exited(child);
      await stub.close();
      await removeTempDir(home);
    }
    for (const url of [`${gateway}/api/health`, `http://127.0.0.1:${port}/api/health`]) {
      let dead = false;
      try {
        await fetch(url);
      } catch {
        dead = true;
      }
      expect(dead, url).toBe(true);
    }
  }, 120_000);
});

describe("openmausbot access", () => {
  it("edits the sign-in allow-list in config.json without a running server", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-cli-access-"));
    const dataDir = join(home, "data");
    const out: string[] = [];
    const err: string[] = [];
    const io = { log: (line: string) => out.push(line), error: (line: string) => err.push(line), ask: async () => "" };
    const base = { command: "access" as const, port: 1, dataDir, tailscale: false, tunnel: false, client: false, pair: true, json: false };
    try {
      expect(await runAccess({ ...base, accessAction: "list" }, io)).toBe(0);
      expect(out.at(-1)).toMatch(/pairing codes only/);
      expect(await runAccess({ ...base, accessAction: "add", email: "Her@Example.test" }, io)).toBe(0);
      expect(await runAccess({ ...base, accessAction: "add", email: "@agentada.test", chatOnly: true }, io)).toBe(0);
      expect(await runAccess({ ...base, accessAction: "add", email: "not-an-email" }, io)).toBe(2);
      const saved = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
      expect(saved.signIn).toEqual({ admins: ["her@example.test"], members: ["@agentada.test"] });
      expect(await runAccess({ ...base, accessAction: "add", email: "her@example.test", chatOnly: true }, io)).toBe(0);
      expect(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")).signIn).toEqual({ admins: [], members: ["@agentada.test", "her@example.test"] });
      out.length = 0;
      expect(await runAccess({ ...base, accessAction: "list" }, io)).toBe(0);
      expect(out.join("\n")).toMatch(/@agentada.test\s+chat and approvals/);
      expect(await runAccess({ ...base, accessAction: "remove", email: "her@example.test" }, io)).toBe(0);
      expect(await runAccess({ ...base, accessAction: "remove", email: "her@example.test" }, io)).toBe(1);
      expect(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")).signIn).toEqual({ admins: [], members: ["@agentada.test"] });
      const rows = readAdminActivityRange(dataDir, { from: new Date(Date.now() - 600_000), to: new Date(Date.now() + 600_000) });
      expect(rows.map((row) => [row.action, row.actor.kind, row.changed])).toEqual([
        ["people.update", "cli", ["signIn.members"]],
        ["people.update", "cli", ["signIn.admins", "signIn.members"]],
        ["people.update", "cli", ["signIn.members"]],
      ]);
      expect(rows[0]!.after).toEqual({ "signIn.members": ["@agentada.test"] });
    } finally {
      await removeTempDir(home);
    }
  });
});

describe.skipIf(process.platform === "win32")("serve --domain", () => {
  it("runs a managed Caddy for the domain and serves the pairing link there", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-cli-domain-"));
    const dataDir = join(home, "data");
    mkdirSync(dataDir, { recursive: true });
    const fake = join(home, "fake-caddy");
    writeFileSync(fake, `#!/bin/sh\necho "$@" > "${join(home, "caddy-args.txt")}"\necho $$ > "${join(home, "caddy.pid")}"\nexec sleep 300\n`, { mode: 0o755 });
    const port = workerPort(21000, 9000);
    const child = spawn(process.execPath, [...CLI, "serve", "--domain", "omb.example.test", "--port", String(port), "--data-dir", dataDir], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, OMB_WEBHOOK_PORT: String(port + 1), OMB_BROWSER_CONNECTION: join(home, "browser-connection.json"), OMB_CADDY_PATH: fake },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (chunk) => (out += String(chunk)));
    child.stderr?.on("data", (chunk) => (out += String(chunk)));
    try {
      const deadline = Date.now() + 60_000;
      while (!out.includes("Get a pairing code:") && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 200));
      expect(out).toContain("https: Caddy serves https://omb.example.test");
      expect(out).toMatch(/^Reach {4}… https:\/\/omb\.example\.test doesn't answer yet/m);
      const pairOut = spawnSync(process.execPath, [...CLI, "pair", "--port", String(port), "--data-dir", dataDir], { cwd: join(SERVER_DIR, ".."), env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8" }).stdout;
      expect(pairOut).toContain("Link           https://omb.example.test/pair#code=");
      const args = readFileSync(join(home, "caddy-args.txt"), "utf8").trim();
      expect(args).toMatch(/^run --config .*Caddyfile --adapter caddyfile$/);
      const caddyfile = readFileSync(join(dataDir, "caddy", "Caddyfile"), "utf8");
      expect(caddyfile).toContain("omb.example.test {");
      expect(caddyfile).toContain(`reverse_proxy 127.0.0.1:${port}`);
      expect(caddyfile).toContain(`reverse_proxy 127.0.0.1:${port + 1}`);
    } finally {
      // Cleanup must not mask the real failure: a server that never reached
      // the Caddy step has no pid file, and the assertions above already
      // named what actually went wrong.
      const caddyPid = existsSync(join(home, "caddy.pid")) ? Number(readFileSync(join(home, "caddy.pid"), "utf8").trim() || "0") : 0;
      child.kill("SIGTERM");
      await exited(child);
      await new Promise((r) => setTimeout(r, 300));
      if (caddyPid) expect(() => process.kill(caddyPid, 0)).toThrow();
      await removeTempDir(home);
    }
  }, 120_000);
});

describe("serve readiness wait", () => {
  it("defaults to a minute, honors OMB_SERVE_READY_TIMEOUT_MS, and keeps the default on a bad value", () => {
    expect(serveReadyTimeoutMs({})).toBe(60_000);
    expect(serveReadyTimeoutMs({ OMB_SERVE_READY_TIMEOUT_MS: "10m" })).toBe(600_000);
    expect(serveReadyTimeoutMs({ OMB_SERVE_READY_TIMEOUT_MS: "nonsense" })).toBe(60_000);
    expect(serveReadyTimeoutMs({ OMB_SERVE_READY_TIMEOUT_MS: "1s" })).toBe(60_000);
    expect(serveReadyTimeoutMs({ OMB_SERVE_READY_TIMEOUT_MS: "  5m " })).toBe(300_000);
    expect(serveReadyTimeoutMs({ OMB_SERVE_READY_TIMEOUT_MS: "120000" })).toBe(120_000);
    expect(serveReadyTimeoutMs({ OMB_SERVE_READY_TIMEOUT_MS: "90" })).toBe(60_000);
    expect(serveReadyTimeoutMs({ OMB_DRAIN_ON_STOP: "1" })).toBe(600_000);
    expect(serveReadyTimeoutMs({ OMB_DRAIN_ON_STOP: "1", OMB_SERVE_READY_TIMEOUT_MS: "2m" })).toBe(120_000);
  });

  it("waits half an hour while a restore is waiting to be installed", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-serve-restore-"));
    try {
      const env = { OMB_DATA_DIR: dataDir };
      mkdirSync(join(dataDir, ".backups"));
      expect(serveReadyTimeoutMs(env), "backups, none being restored").toBe(60_000);
      writeFileSync(join(dataDir, ".backups", "pending-restore.json"), JSON.stringify({ id: "fixture" }));
      expect(serveReadyTimeoutMs(env)).toBe(1_800_000);
      expect(serveReadyTimeoutMs({ ...env, OMB_SERVE_READY_TIMEOUT_MS: "5m" }), "set for slow starts, too short for a restore").toBe(1_800_000);
      expect(serveReadyTimeoutMs({ ...env, OMB_SERVE_READY_TIMEOUT_MS: "45m" })).toBe(2_700_000);
    } finally {
      await removeTempDir(dataDir);
    }
  });
});
