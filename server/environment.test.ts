import { MIN_EXTENSION_VERSION } from "../shared/mausbot-protocol.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { environmentDescriptor, loadEnvironmentId, reportableServerVersion, serverInstall, serverVersion } from "./environment.ts";

const dirs: string[] = [];

function loadEnvironmentIdInChild(dataDir: string): Promise<string> {
  const moduleUrl = new URL("./environment.ts", import.meta.url).href;
  const source = `import { loadEnvironmentId } from ${JSON.stringify(moduleUrl)}; process.stdout.write(loadEnvironmentId(process.argv[1]));`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", source, dataDir],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`Environment identity child exited ${String(code)}: ${stderr}`));
    });
  });
}

function importComputerProvidersInChild(dataDir: string): Promise<void> {
  const boatUrl = new URL("./boat.ts", import.meta.url).href;
  const vpsUrl = new URL("./vps-computer.ts", import.meta.url).href;
  const source = `await import(${JSON.stringify(boatUrl)}); await import(${JSON.stringify(vpsUrl)});`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", source],
      {
        env: { ...process.env, OMB_DATA_DIR: dataDir },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Provider import child exited ${String(code)}: ${stderr}`));
    });
  });
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.OMB_APP_VERSION;
  delete process.env.OMB_ENVIRONMENT_LABEL;
  delete process.env.OMB_SERVER_NAME;
});

describe("environment identity", () => {
  it("creates the id once, owner-only, and keeps it across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-env-"));
    dirs.push(dir);
    const id = loadEnvironmentId(dir);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    if (process.platform !== "win32") expect(statSync(join(dir, "environment-id")).mode & 0o777).toBe(0o600); // Windows has no POSIX modes
    expect(loadEnvironmentId(dir)).toBe(id);
  });

  it("publishes one complete id when independent processes start together", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-env-"));
    dirs.push(dir);

    const ids = await Promise.all(Array.from({ length: 12 }, () => loadEnvironmentIdInChild(dir)));
    expect(new Set(ids)).toEqual(new Set([ids[0]]));
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(readFileSync(join(dir, "environment-id"), "utf8")).toBe(`${ids[0]}\n`);
    expect(readdirSync(dir)).toEqual(["environment-id"]);
  });

  it("fails closed instead of rotating a malformed existing identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-env-"));
    dirs.push(dir);
    const file = join(dir, "environment-id");
    writeFileSync(join(dir, "environment-id"), "garbage\n");
    expect(() => loadEnvironmentId(dir)).toThrow(/not a valid UUID; refusing to replace it/);
    expect(readFileSync(file, "utf8")).toBe("garbage\n");
  });

  it("rejects UUID-shaped garbage and an unreadable identity path", () => {
    const malformedDir = mkdtempSync(join(tmpdir(), "omb-env-"));
    dirs.push(malformedDir);
    writeFileSync(join(malformedDir, "environment-id"), "------------------------------------\n");
    expect(() => loadEnvironmentId(malformedDir)).toThrow(/not a valid UUID/);

    const unreadableDir = mkdtempSync(join(tmpdir(), "omb-env-"));
    dirs.push(unreadableDir);
    mkdirSync(join(unreadableDir, "environment-id"));
    expect(() => loadEnvironmentId(unreadableDir)).toThrow(/Cannot read the existing environment identity/);
  });

  it("does not create the data directory merely by importing computer providers", async () => {
    const parent = mkdtempSync(join(tmpdir(), "omb-provider-import-"));
    dirs.push(parent);
    const dataDir = join(parent, "not-created-yet");
    await importComputerProvidersInChild(dataDir);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("describes the server for clients without leaking anything secret", () => {
    process.env.OMB_APP_VERSION = "0.1.99";
    process.env.OMB_ENVIRONMENT_LABEL = "cab mini";
    const d = environmentDescriptor({ environmentId: "abc", desktopManaged: true, extensionLogin: true });
    expect(d).toEqual({
      environmentId: "abc",
      label: "cab mini",
      platform: process.platform,
      version: "0.1.99",
      capabilities: {
        remoteSessions: true, moveBack: 1, botCode: 1, selfUpdate: "desktop-managed", emailSignIn: false, jobs: true,
        extension: { protocol: { min: 1, max: 1 }, minExtensionVersion: MIN_EXTENSION_VERSION, login: true, link: false, emailApp: false, hostedApp: false, bind: false },
      },
    });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: true }).capabilities, "MausBot signs in through a desktop app only").not.toHaveProperty("extension");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true }).capabilities, "no trusted extension ID: nothing about MausBot is advertised").not.toHaveProperty("extension");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: true, extensionTrusted: true }).capabilities.extension, "a Cloud that trusts it binds MausBot's codes")
      .toMatchObject({ bind: true, login: false });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true, extensionLogin: false, link: true }).capabilities.extension?.login, "a link alone never says MausBot can sign in here").toBe(false);
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false }).capabilities.selfUpdate).toBe("operator");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true }).capabilities, "the desktop updates its own server").not.toHaveProperty("install");
    const none = () => false;
    expect(serverInstall({}, "/home/me/.npm/_npx/1a2b/node_modules/openmausbot/dist-server/index.js", none)).toBe("npx");
    expect(serverInstall({ OMB_CLI_PREFIX: "docker compose exec omb openmausbot" }, "/app/dist-server/index.js", none)).toBe("docker");
    expect(serverInstall({}, "/app/dist-server/index.js", () => true)).toBe("docker");
    expect(serverInstall({}, "/repo/server/index.ts", none)).toBe("source");
    expect(serverInstall({}, "/usr/lib/node_modules/openmausbot/dist-server/index.js", none)).toBe("global");
    // The rootless Podman service: its unit marks it, whatever its CLI prefix says.
    expect(serverInstall({ OMB_PODMAN_SERVICE: "~/.local/share/openmausbot", OMB_CLI_PREFIX: "podman exec -it openmausbot openmausbot" }, "/app/dist-server/index.js", none)).toBe("podman-service");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true, sharedComputers: false }).capabilities)
      .not.toHaveProperty("sharedComputers");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true, sharedComputers: true, extensionLogin: true }).capabilities)
      .toEqual({ remoteSessions: true, sharedComputers: true, lendingDetails: true, commandTimeouts: true, longCommands: true, fileEdits: true, parallelJobs: true, lentMcp: true, mcpCaller: true, moveBack: 1, botCode: 1, selfUpdate: "desktop-managed", emailSignIn: false, jobs: true, extension: expect.objectContaining({ login: true }) });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: true }).capabilities)
      .toEqual({ remoteSessions: true, cloudHome: true, move: 1, copyChief: 1, moveBack: 1, botCode: 1, selfUpdate: "operator", install: expect.any(String), emailSignIn: false, jobs: true });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: false }).capabilities).not.toHaveProperty("cloudHome");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true }).capabilities, "only a Cloud home, or a server one person owns, takes a move").not.toHaveProperty("move");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, ownHome: true }).capabilities).toEqual({ remoteSessions: true, move: 1, botMove: 1, botCode: 1, selfUpdate: "operator", install: expect.any(String), emailSignIn: false, jobs: true });
    // A bot moves back only to or from a person's own Cloud or their desktop's own server; a team's Cloud and a server one
    // person runs by hand never offer it.
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: true, cloudTeam: true }).capabilities).not.toHaveProperty("moveBack");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, ownHome: false }).capabilities).not.toHaveProperty("move");
    // One bot moves to or from a computer or a server only while nobody but its one owner can sign in there (`ownHome` is
    // own-home.ts takesMove, read as each description is made); a person's own Cloud says it while nobody else can sign
    // in to it (`cloudBotMove`), and a team's Cloud never.
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true, ownHome: true }).capabilities).toMatchObject({ botMove: 2, moveBack: 1 });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: true, cloudBotMove: true }).capabilities).toMatchObject({ cloudHome: true, move: 1, botMove: 1, botCode: 1, moveBack: 1 });
    for (const shared of [{ desktopManaged: true }, { desktopManaged: true, ownHome: false }, { desktopManaged: false, ownHome: false }, { desktopManaged: false, cloudHome: true, ownHome: true },
      { desktopManaged: false, cloudHome: true, cloudTeam: true }, { desktopManaged: false, cloudHome: true, cloudBotMove: false }, { desktopManaged: false, cloudHome: true, cloudTeam: true, cloudBotMove: true },
      { desktopManaged: true, cloudBotMove: true }]) {
      expect(environmentDescriptor({ environmentId: "abc", ...shared }).capabilities, JSON.stringify(shared)).not.toHaveProperty("botMove");
    }
    // A lent computer may lend its internet connection only to a Cloud home that lends at all.
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, cloudHome: true, sharedComputers: true }).capabilities)
      .toEqual({ remoteSessions: true, sharedComputers: true, lendingDetails: true, commandTimeouts: true, longCommands: true, fileEdits: true, parallelJobs: true, deviceLink: true, lentMcp: true, mcpCaller: true, myChromeLink: true, computerAsks: true, cloudHome: true, move: 1, copyChief: 1, moveBack: 1, botCode: 1, selfUpdate: "operator", install: expect.any(String), emailSignIn: false, jobs: true });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true, sharedComputers: true }).capabilities).not.toHaveProperty("deviceLink");
  });

  it("advertises lentMcp wherever computers are lent, except on a team Cloud", () => {
    const base = { environmentId: "abc", desktopManaged: false };
    expect(environmentDescriptor({ ...base, sharedComputers: true, cloudHome: true }).capabilities.lentMcp).toBe(true);
    expect(environmentDescriptor({ ...base, sharedComputers: true, cloudHome: true, cloudTeam: true }).capabilities).not.toHaveProperty("lentMcp");
    expect(environmentDescriptor({ ...base, sharedComputers: true, cloudHome: true, cloudTeam: true }).capabilities).not.toHaveProperty("mcpCaller");
    expect(environmentDescriptor({ ...base, sharedComputers: false, cloudHome: true }).capabilities).not.toHaveProperty("lentMcp");
  });

  it("advertises myChromeLink only on a personal Cloud home with lending", () => {
    const base = { environmentId: "abc", desktopManaged: false };
    expect(environmentDescriptor({ ...base, sharedComputers: true, cloudHome: true }).capabilities.myChromeLink).toBe(true);
    expect(environmentDescriptor({ ...base, sharedComputers: true, cloudHome: true, cloudTeam: true }).capabilities).not.toHaveProperty("myChromeLink");
    expect(environmentDescriptor({ ...base, sharedComputers: true, cloudHome: false }).capabilities).not.toHaveProperty("myChromeLink");
    expect(environmentDescriptor({ ...base, sharedComputers: false, cloudHome: true }).capabilities).not.toHaveProperty("myChromeLink");
  });

  it("says a team's Cloud home is a team's, so a sign-in page names the team", () => {
    const base = { environmentId: "abc", desktopManaged: false, label: "Acme Labs" };
    expect(environmentDescriptor({ ...base, cloudHome: true, cloudTeam: true }).capabilities.cloudTeam).toBe(true);
    expect(environmentDescriptor({ ...base, cloudHome: true }).capabilities).not.toHaveProperty("cloudTeam");
  });

  it("tells a caller not signed in no host name or OS, keeps the version, and tells a signed-in one all as before", () => {
    delete process.env.OMB_ENVIRONMENT_LABEL;
    delete process.env.OMB_SERVER_NAME;
    process.env.OMB_APP_VERSION = "0.1.200";
    const stranger = environmentDescriptor({ environmentId: "abc", desktopManaged: false, signedIn: false });
    expect(stranger.label).toBe("");
    expect(stranger).not.toHaveProperty("platform");
    expect(stranger.version).toBe("0.1.200");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, signedIn: true })).toMatchObject({ label: hostname(), platform: process.platform, version: "0.1.200" });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false })).toMatchObject({ label: hostname(), platform: process.platform });
    process.env.OMB_TERMINAL_START = "1";
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, signedIn: false, atLoopback: true })).toEqual({ ...stranger, capabilities: { ...stranger.capabilities, terminalStart: true } });
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, signedIn: false, atLoopback: false })).toEqual(stranger);
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: true, signedIn: false, atLoopback: true }).capabilities).not.toHaveProperty("terminalStart");
    process.env.OMB_SERVER_NAME = "Public Box";
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, signedIn: false }).label).toBe("Public Box");
    expect(environmentDescriptor({ environmentId: "abc", desktopManaged: false, signedIn: false, label: "Acme" }).label).toBe("Acme");
  });

  it("falls back to the checkout's package.json version, then to unknown", () => {
    delete process.env.OMB_APP_VERSION;
    expect(serverVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("reads the version the bundle carries when no package.json sits beside it, as in the Cloud home image", () => {
    delete process.env.OMB_APP_VERSION;
    const image = mkdtempSync(join(tmpdir(), "omb-image-"));
    dirs.push(image);
    const bundle = join(image, "dist-server");
    mkdirSync(bundle);
    expect(serverVersion(bundle)).toBe("unknown");
    writeFileSync(join(bundle, "package.json"), '{"type":"module"}\n');
    expect(serverVersion(bundle)).toBe("unknown");
    writeFileSync(join(bundle, "package.json"), '{"type":"module","version":"0.1.117"}\n');
    expect(serverVersion(bundle)).toBe("0.1.117");
    process.env.OMB_APP_VERSION = "0.1.120";
    expect(serverVersion(bundle)).toBe("0.1.120");
    delete process.env.OMB_APP_VERSION;
  });

  it("reports only a release version to the control plane", () => {
    expect(reportableServerVersion("0.1.153")).toBe("0.1.153");
    expect(reportableServerVersion("0.2.0-beta.1")).toBe("0.2.0-beta.1");
    expect(reportableServerVersion("0.2.0+build.7")).toBe("0.2.0+build.7");
    expect(reportableServerVersion("unknown")).toBeUndefined();
    expect(reportableServerVersion("0.1.153-rc 1")).toBeUndefined();
    expect(reportableServerVersion("0.1.153-")).toBeUndefined();
    expect(reportableServerVersion("v0.1.153")).toBeUndefined();
    expect(reportableServerVersion("1234567890.0.0")).toBeUndefined();
    expect(reportableServerVersion("")).toBeUndefined();
  });
});
