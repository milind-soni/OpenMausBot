import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stagedCloudflaredPath } from "../electron/managed-companion-tunnel.mjs";
import { runLogin, runLogout, runStatus, type CliIo, type CliOptions } from "./cli.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startControlPlaneStub, type ControlPlaneStub } from "./testing/control-plane-stub.ts";
import { freePortBlock } from "./testing/ports.ts";
import {
  cleanupTunnelOrigin,
  createTunnelAccount,
  createTunnelOrigin,
  describeTunnelAccount,
  describeTunnelState,
  ensureCloudflared,
  fleetAccess,
  fleetCredential,
  guardianEntry,
  openTunnelCredentials,
  platformName,
  prepareEntry,
  startTunnel,
  TUNNEL_CREDENTIALS_FILE,
  tunnelAccess,
  type ManagedTunnelAccess,
  type RunningTunnel,
} from "./tunnel.ts";

const posix = process.platform !== "win32";

function options(dataDir: string, extra: Partial<CliOptions> = {}): CliOptions {
  return { command: "login", port: 1, dataDir, tailscale: false, tunnel: false, client: false, pair: true, json: false, ...extra };
}

function fakeIo(answers: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { log: (line) => out.push(line), error: (line) => err.push(line), ask: async () => answers.shift() ?? "" };
  return { io, out, err };
}

describe("the headless cloudflared connector", () => {
  let dir: string;
  let here: string;
  let dataDir: string;
  let staged: string;
  let marker: string;
  let lines: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-tunnel-connector-"));
    here = join(dir, "bundle");
    dataDir = join(dir, "data");
    staged = join(dataDir, "dist-native", "cloudflared", `${process.platform}-${process.arch}`, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
    marker = join(dir, "prepare-args.json");
    lines = [];
    mkdirSync(here, { recursive: true });
    writeFileSync(join(here, "prepare-cloudflared.js"), `
      const fs = require("node:fs");
      const path = require("node:path");
      fs.writeFileSync(process.env.MARKER, JSON.stringify(process.argv.slice(2)));
      if (process.env.FAIL_PREPARE) process.exit(41);
      const root = process.argv[process.argv.indexOf("--root") + 1];
      const file = path.join(root, "dist-native", "cloudflared", \`${process.platform}-${process.arch}\`, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "fresh");
    `);
  });
  afterEach(() => removeTempDir(dir));

  it("refreshes a staged connector before returning it", async () => {
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, "stale");

    const found = await ensureCloudflared({ dataDir, here, env: { PATH: "", MARKER: marker }, log: (line) => lines.push(line) });

    expect(found).toBe(staged);
    expect(existsSync(marker)).toBe(true);
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual(["--current", "--root", dataDir]);
    expect(readFileSync(staged, "utf8")).toBe("fresh");
    expect(lines.join("\n")).not.toMatch(/downloading/i);
  });

  it("honours an explicit override even when it names the staged path", async () => {
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, "override");
    expect(await ensureCloudflared({
      dataDir, here, env: { PATH: "", MARKER: marker, OMB_CLOUDFLARED_PATH: staged }, log: (line) => lines.push(line),
    })).toBe(staged);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(staged, "utf8")).toBe("override");
    expect(lines).toEqual([]);
  });

  it("uses a PATH connector without preparing it when none is staged", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const executable = join(bin, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
    writeFileSync(executable, "path");
    expect(await ensureCloudflared({ dataDir, here, env: { PATH: bin, MARKER: marker }, log: (line) => lines.push(line) })).toBe(executable);
    expect(existsSync(marker)).toBe(false);
    expect(lines).toEqual([]);
  });

  it("rejects a failed refresh instead of returning the stale connector", async () => {
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, "stale");
    await expect(ensureCloudflared({
      dataDir, here, env: { PATH: "", MARKER: marker, FAIL_PREPARE: "1" }, log: (line) => lines.push(line),
    })).rejects.toThrow("the cloudflared refresh failed (exit 41)");
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual(["--current", "--root", dataDir]);
    expect(readFileSync(staged, "utf8")).toBe("stale");
  });

  it("prepares a connector when none is found", async () => {
    expect(await ensureCloudflared({ dataDir, here, env: { PATH: "", MARKER: marker }, log: (line) => lines.push(line) })).toBe(staged);
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual(["--current", "--root", dataDir]);
    expect(readFileSync(staged, "utf8")).toBe("fresh");
    expect(lines.join("\n")).toMatch(/downloading/i);
  });

  it("uses the Windows executable name in the shared staged path", () => {
    expect(stagedCloudflaredPath({ appPath: dataDir, platform: "win32", arch: "x64" }))
      .toBe(join(dataDir, "dist-native", "cloudflared", "win32-x64", "cloudflared.exe"));
  });
});

describe("tunnel credentials: a private file, and unreadable is not empty", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-tunnel-cred-"));
  });
  afterEach(() => removeTempDir(dir));

  it("starts empty, writes 0600, and re-tightens a loosened file on open", async () => {
    const fresh = openTunnelCredentials(dir);
    expect(fresh.status).toBe("empty");
    await fresh.update((doc) => ({ ...doc, hello: "world" }));
    const file = join(dir, TUNNEL_CREDENTIALS_FILE);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hello: "world" });
    if (posix) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      chmodSync(file, 0o644);
      expect(openTunnelCredentials(dir).status).toBe("ok");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(openTunnelCredentials(dir).read()).toEqual({ hello: "world" });
  });

  it("refuses to write over a file it could not read, so a real account is never replaced by a fresh one", async () => {
    writeFileSync(join(dir, TUNNEL_CREDENTIALS_FILE), "{not json");
    const broken = openTunnelCredentials(dir);
    expect(broken.status).toBe("unavailable");
    await expect(broken.update((doc) => ({ ...doc, x: 1 }))).rejects.toThrow(/could not be read/);
    expect(readFileSync(join(dir, TUNNEL_CREDENTIALS_FILE), "utf8")).toBe("{not json");
  });
});

describe("login and logout against the control plane", () => {
  let dir: string;
  let stub: ControlPlaneStub;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-tunnel-login-"));
    stub = await startControlPlaneStub();
    vi.stubEnv("OMB_CONTROL_PLANE_URL", stub.url);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await stub.close();
    await removeTempDir(dir);
  });

  it("an emailed code signs this machine in and reserves its public address; logout releases it", async () => {
    const wrong = fakeIo(["00000000"]);
    expect(await runLogin(options(dir, { email: "milind@example.test" }), wrong.io)).toBe(1);
    expect(wrong.err.join("\n")).toMatch(/sign-in failed/);
    expect(describeTunnelAccount(openTunnelCredentials(dir).read()).email).toBeNull();

    const right = fakeIo([stub.otp]);
    expect(await runLogin(options(dir, { email: "milind@example.test" }), right.io)).toBe(0);
    expect(right.out.join("\n")).toContain(`This machine's public address: ${stub.endpointUrl}`);
    const doc = openTunnelCredentials(dir).read();
    expect(describeTunnelAccount(doc)).toMatchObject({ email: "milind@example.test", address: stub.endpointUrl });
    expect(tunnelAccess(doc)?.token).toBe(stub.connectorToken);
    expect(stub.calls).toContain("POST /v1/installations");
    expect(stub.calls).toContain("POST /v1/installations/self/endpoint");
    expect([...stub.installations.values()][0]).toMatchObject({ platform: platformName() });
    if (posix) expect(statSync(join(dir, TUNNEL_CREDENTIALS_FILE)).mode & 0o777).toBe(0o600);

    const status = fakeIo([]);
    await runStatus(options(dir, { command: "status" }), status.io);
    expect(status.out.join("\n")).toContain(`MausBot web address: ${stub.endpointUrl}`);

    const bye = fakeIo([]);
    expect(await runLogout(options(dir, { command: "logout" }), bye.io)).toBe(0);
    expect(bye.out.join("\n")).toContain("is released");
    expect(describeTunnelAccount(openTunnelCredentials(dir).read()).email).toBeNull();
    expect(stub.calls).toContain("DELETE /v1/installations/self/endpoint");
    expect(stub.calls).toContain("POST /api/auth/sign-out");
  });

  it.each([["with", { retryAfter: 840 }, /Wait 14 minutes, then try again/], ["without", {}, /Wait a few minutes, then try again/]])("over the send limit %s a stated wait, a code already in hand still signs in", async (_wait, limit, wait) => {
    stub.codeRefusals.push({ status: 429, error: "rate_limited", ...limit });
    const person = fakeIo([stub.otp]);
    const asked = vi.spyOn(person.io, "ask");
    expect(await runLogin(options(dir, { email: "milind@example.test" }), person.io)).toBe(0);
    expect(person.err.join("\n")).toMatch(/^could not send a sign-in code/);
    expect(person.err.join("\n")).toMatch(wait);
    expect(asked.mock.calls).toEqual([["If you already have an 8-digit code for milind@example.test, enter it: "]]);
    expect(describeTunnelAccount(openTunnelCredentials(dir).read()).email).toBe("milind@example.test");
    expect(stub.calls.filter((call) => call.endsWith("/send-verification-otp"))).toHaveLength(1);
  });

  it("asks for no code when the email could not be sent", async () => {
    stub.codeRefusals.push({ status: 503, error: "email_not_sent" });
    const person = fakeIo([stub.otp]);
    const asked = vi.spyOn(person.io, "ask");
    expect(await runLogin(options(dir, { email: "milind@example.test" }), person.io)).toBe(1);
    expect(person.err.join("\n")).toContain("We could not send the code. Try again.");
    expect(asked).not.toHaveBeenCalled();
  });

  it("tells the control plane the release this server runs, and no version at all when it cannot read one", async () => {
    vi.stubEnv("OMB_APP_VERSION", "0.1.153");
    expect(await runLogin(options(dir, { email: "milind@example.test" }), fakeIo([stub.otp]).io)).toBe(0);
    expect([...stub.installations.values()][0]?.appVersion).toBe("0.1.153");

    expect(await runLogout(options(dir, { command: "logout" }), fakeIo([]).io)).toBe(0);
    stub.installations.clear();
    vi.stubEnv("OMB_APP_VERSION", "unknown");
    expect(await runLogin(options(dir, { email: "milind@example.test" }), fakeIo([stub.otp]).io)).toBe(0);
    expect([...stub.installations.values()][0]?.appVersion).toBeNull();
  });

  it("a running serve --tunnel re-creates a reclaimed endpoint behind the same address and reconnects", async () => {
    expect(await runLogin(options(dir, { email: "milind@example.test" }), fakeIo([stub.otp]).io)).toBe(0);
    const pending = new Map<number, () => void>();
    let nextTimer = 1;
    let clock = 1_000_000;
    const restarts: ManagedTunnelAccess[] = [];
    const running: RunningTunnel = {
      address: stub.endpointUrl,
      state: () => ({ status: "ready", ready: true }),
      started: Promise.resolve({ status: "ready", ready: true }),
      restart: async (access) => {
        restarts.push(access);
        return { status: "ready", ready: true };
      },
      stop: async () => {},
    };
    let serving: RunningTunnel | null = null;
    const account = createTunnelAccount({
      dataDir: dir,
      version: "test",
      recovery: { running: () => serving },
      clock: {
        setTimer: (callback, _milliseconds) => {
          pending.set(nextTimer, callback);
          return nextTimer++;
        },
        clearTimer: (handle) => {
          pending.delete(handle as number);
        },
        now: () => clock,
      },
    });
    const fire = () => {
      const due = [...pending.values()];
      pending.clear();
      for (const callback of due) callback();
    };
    try {
      serving = running;
      await account.service.restore();
      expect(stub.calls.filter((call) => call === "GET /v1/installations/self/endpoint")).toHaveLength(1);
      expect(restarts).toEqual([]);

      // Weeks offline with the process alive; the control plane reclaimed the tunnel.
      const replacement = stub.reclaim();
      clock += 30 * 24 * 60 * 60_000;
      fire();
      await vi.waitFor(() => expect(restarts).toEqual([{ endpoint: stub.endpointUrl, token: replacement }]));
      expect(tunnelAccess(openTunnelCredentials(dir).read())).toEqual({ endpoint: stub.endpointUrl, token: replacement });
      expect(stub.calls.filter((call) => call === "POST /api/auth/email-otp/send-verification-otp")).toHaveLength(1);

      serving = null;
      account.service.dispose();
      expect(pending.size).toBe(0);
    } finally {
      account.service.dispose();
    }
  });

  it("an unusable control-plane override is a clear error, not a silent default", async () => {
    vi.stubEnv("OMB_CONTROL_PLANE_URL", "ftp://nope");
    const io = fakeIo([]);
    expect(await runLogin(options(dir, { email: "a@b.test" }), io.io)).toBe(1);
    expect(io.err.join("\n")).toMatch(/OMB_CONTROL_PLANE_URL/);
  });
});

describe("where the pieces are", () => {
  it("names the platform the control plane's way and prefers the bundled guardian and downloader", () => {
    expect(platformName("darwin")).toBe("darwin");
    expect(platformName("win32")).toBe("windows");
    expect(platformName("linux")).toBe("linux");
    const bundled = mkdtempSync(join(tmpdir(), "omb-tunnel-bundled-"));
    try {
      expect(guardianEntry(bundled)).toBeNull();
      writeFileSync(join(bundled, "tunnel-guardian.js"), "");
      expect(guardianEntry(bundled)).toBe(join(bundled, "tunnel-guardian.js"));
      expect(prepareEntry(bundled)).toMatch(/scripts[\\/]prepare-cloudflared\.mjs$/);
      writeFileSync(join(bundled, "prepare-cloudflared.js"), "");
      expect(prepareEntry(bundled)).toBe(join(bundled, "prepare-cloudflared.js"));
    } finally {
      void removeTempDir(bundled);
    }
    expect(guardianEntry()).toMatch(/managed-companion-guardian-main\.mjs$/);
  });

  it("describes tunnel states in one line each", () => {
    expect(describeTunnelState({ status: "starting", ready: false }, "https://c-1.example")).toBe("tunnel: connecting…");
    expect(describeTunnelState({ status: "ready", ready: true }, "https://c-1.example")).toBe("tunnel: live at https://c-1.example");
    expect(describeTunnelState({ status: "retrying", ready: false, error: "The secure connection could not be verified.", retryInMs: 4000 }, "x")).toBe(
      "tunnel: The secure connection could not be verified. retrying in 4s",
    );
    expect(describeTunnelState({ status: "unavailable", ready: false, error: "no connector" }, "x")).toBe("tunnel: no connector");
  });
});

describe.skipIf(!posix)("startTunnel: guardian, gateway and connector, verified through the gateway", () => {
  it("forwards the public address to the harness socket (no peer address = remote) and tears everything down on stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-tunnel-run-"));
    const origin = createTunnelOrigin();
    const pidFile = join(dir, "connector.pid");
    const fake = join(dir, "cloudflared");
    writeFileSync(fake, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 300\n`, { mode: 0o755 });
    const harness = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ app: "openmausbot", url: req.url, peer: req.socket.remoteAddress ?? null }));
    });
    await new Promise<void>((done) => harness.listen(origin.socketPath, done));
    const originPort = await freePortBlock([0], 29_600);
    const endpoint = "https://c-stub.openmausbot.invalid";
    const guardian = guardianEntry();
    expect(guardian).toBeTruthy();
    const states: string[] = [];
    const tunnel = startTunnel({
      dataDir: dir,
      access: { endpoint, token: `connector-${"t".repeat(60)}` },
      originTarget: { pid: process.pid, socketPath: origin.socketPath },
      binaryPath: fake,
      guardian: guardian ?? "",
      env: { ...process.env, OMB_TUNNEL_ORIGIN_PORT: String(originPort) },
      fetchImpl: (input, init) => fetch(String(input).replace(endpoint, `http://127.0.0.1:${originPort}`), init),
      onState: (state) => states.push(state.status),
    });
    try {
      const settled = await tunnel.started;
      expect(settled.status, states.join(",")).toBe("ready");
      const viaGateway: any = await (await fetch(`http://127.0.0.1:${originPort}/api/health`)).json();
      expect(viaGateway.app).toBe("openmausbot");
      expect(viaGateway.peer).toBeNull();
      // the connector is spawned right after the gateway binds; its shell writes the pid a moment later
      const connectorPidOtherThan = async (previous: number) => {
        let pid = 0;
        for (let tries = 0; tries < 50 && (!pid || pid === previous); tries += 1) {
          pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
          if (!pid || pid === previous) await new Promise((r) => setTimeout(r, 100));
        }
        return pid === previous ? 0 : pid;
      };
      const firstPid = await connectorPidOtherThan(0);
      expect(firstPid).toBeGreaterThan(0);
      expect((await tunnel.restart({ endpoint, token: `connector-${"t".repeat(60)}` })).status).toBe("ready");
      expect(Number(readFileSync(pidFile, "utf8").trim())).toBe(firstPid);
      expect((await tunnel.restart({ endpoint, token: `connector-${"u".repeat(60)}` })).status).toBe("ready");
      const connectorPid = await connectorPidOtherThan(firstPid);
      expect(connectorPid).toBeGreaterThan(0);
      expect(() => process.kill(firstPid, 0)).toThrow();
      await tunnel.stop();
      expect(tunnel.state().status).toBe("stopped");
      await new Promise((r) => setTimeout(r, 300));
      expect(() => process.kill(connectorPid, 0)).toThrow();
      await expect(fetch(`http://127.0.0.1:${originPort}/api/health`)).rejects.toThrow();
    } finally {
      await tunnel.stop().catch(() => undefined);
      harness.close();
      cleanupTunnelOrigin(origin);
      await removeTempDir(dir);
    }
  }, 30_000);
});

describe("a fleet's credential in the environment", () => {
  it("gets the public address with no account file and no emailed code; a rejected credential is a clear error", async () => {
    const stub = await startControlPlaneStub();
    try {
      const env = { ...process.env, OMB_CONTROL_PLANE_URL: stub.url };
      expect(fleetCredential({})).toBeNull();
      expect(fleetCredential({ OMB_INSTALLATION_CREDENTIAL: "   " })).toBeNull();
      const credential = stub.seedInstallation("boat-1");
      expect(fleetCredential({ OMB_INSTALLATION_CREDENTIAL: ` ${credential} ` })).toBe(credential);
      const access = await fleetAccess({ credential, env, version: "9.8.7" });
      expect(access).toEqual({ endpoint: stub.endpointUrl, token: stub.connectorToken });
      expect(stub.calls).toContain("POST /v1/installations/self/endpoint");
      // The fleet created the installation without a version; the endpoint request reports this server's release.
      expect([...stub.installations.values()].find((inst) => inst.credential === credential)?.appVersion).toBe("9.8.7");
      expect(stub.calls.some((call) => call.includes("/api/auth/"))).toBe(false);
      await expect(fleetAccess({ credential: `omb_install_${"x".repeat(22)}.${"y".repeat(43)}`, env })).rejects.toThrow(/rejected/);
      await expect(fleetAccess({ credential, env: { ...env, OMB_CONTROL_PLANE_URL: "ftp://nope" } })).rejects.toThrow(/OMB_CONTROL_PLANE_URL/);
    } finally {
      await stub.close();
    }
  });
});
