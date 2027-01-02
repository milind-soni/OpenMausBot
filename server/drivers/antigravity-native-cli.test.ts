import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as tar from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";

import { botBox } from "../bot-box/box.ts";
import { distrustHomePrograms } from "../bot-box/program-trust.ts";
import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { antigravityRuntimesRoot } from "../engine-roots.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import {
  antigravityCliSessionMode,
  antigravityLaunchArgs,
  antigravityProfileDirectory,
  antigravitySteersWithPrompt,
  isValidAntigravityInitializeResult,
  prepareAntigravityProfile,
  validateAntigravityRuntime,
} from "./antigravity-acp.ts";
import { activeAntigravityCli, isAntigravityCliName } from "./antigravity-cli-install.ts";
import type { AntigravityCliReleaseAsset } from "./antigravity-cli-release.ts";
import { resolveAntigravityReleaseAsset } from "./antigravity-release.ts";
import { antigravityCliUpdate, installAntigravityRuntime, resolveAntigravityRuntime } from "./antigravity-runtime.ts";
import { stageAntigravitySkills } from "./antigravity-skills.ts";
import { antigravityManagedRuntime } from "../engine-updates-host.ts";
import { createEngineUpdater } from "../engine-updates.ts";
import { ANTIGRAVITY_WAIT_NOTE, AntigravityDriver } from "./antigravity.ts";

// The opt-in, before any module reads it: this file tests the native CLI switched on.
vi.hoisted(() => { process.env.OMB_ANTIGRAVITY_NATIVE_CLI = "1"; });

const WAIT_NOTE = { type: "text", text: ANTIGRAVITY_WAIT_NOTE };
const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");
const WINDOWS = process.platform === "win32";
const NAME = WINDOWS ? "agy.exe" : "antigravity";
const ORIGIN = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
const scratch: string[] = [];
const instances: ProviderInstance[] = [];

function folder(): string {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-cli-"));
  scratch.push(directory);
  return directory;
}

/** A release as Google's channel names it, with the bytes its address serves. */
async function release(version: string, members: Record<string, string | { link: string }> = { [NAME]: `#!/bin/sh\necho ${version}\n` }) {
  let bytes: Buffer;
  if (WINDOWS) bytes = Buffer.from(String(Object.values(members)[0]));
  else {
    const source = folder();
    for (const [name, content] of Object.entries(members)) {
      if (typeof content === "string") writeFileSync(join(source, name), content, { mode: 0o755 });
      else symlinkSync(content.link, join(source, name));
    }
    const archive = join(folder(), "cli.tar.gz");
    await tar.c({ gzip: true, file: archive, cwd: source, portable: true }, Object.keys(members));
    bytes = readFileSync(archive);
  }
  const asset: AntigravityCliReleaseAsset = {
    version, url: `${ORIGIN}${version}-1/fixture`, sha512: createHash("sha512").update(bytes).digest("hex"),
    executable: { name: NAME }, format: WINDOWS ? "executable" : "tar.gz",
  };
  return { asset, bytes };
}

function serving(files: Array<{ asset: AntigravityCliReleaseAsset; bytes: Buffer }>, finalUrl?: string) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    asked.push(String(url));
    const file = files.find(({ asset }) => asset.url === String(url));
    if (!file) return new Response("missing", { status: 404 });
    const response = new Response(file.bytes);
    Object.defineProperty(response, "url", { value: finalUrl ?? String(url) });
    return response;
  }) as typeof fetch;
  return { fetchImpl, asked };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const instance of instances.splice(0)) await instance.dispose();
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

it.skipIf(WINDOWS)("removes a read-only engine release without opening a linked directory", async () => {
  const root = folder();
  const other = folder();
  const release = join(root, "tools", "versions", "release");
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "engine"), "fixture");
  writeFileSync(join(other, "untouched"), "outside");
  symlinkSync(other, join(release, "link"), "dir");
  chmodSync(other, 0o555);
  chmodSync(release, 0o555);
  try {
    await removeTempDir(root);
    expect(existsSync(root)).toBe(false);
    expect(statSync(other).mode & 0o777).toBe(0o555);
    expect(readFileSync(join(other, "untouched"), "utf8")).toBe("outside");
  } finally {
    chmodSync(other, 0o700);
  }
});

describe("installing the native CLI from Google's channel", () => {
  it("verifies, unpacks, checks and activates a release, then reuses it without another download", async () => {
    const baseDir = folder();
    const one = await release("1.5.7");
    const { fetchImpl, asked } = serving([one]);
    const validate = vi.fn(async () => {});
    const installed = await installAntigravityRuntime({ baseDir, fetchImpl, validate, cliRelease: one.asset });
    expect(installed).toMatchObject({ harnessPath: null, source: "managed", version: "1.5.7" });
    expect(installed.executablePath.endsWith(join(one.asset.sha512.slice(0, 64), NAME))).toBe(true);
    if (!WINDOWS) expect(readFileSync(installed.executablePath, "utf8")).toBe("#!/bin/sh\necho 1.5.7\n");
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ harnessPath: null, version: "1.5.7" }), "1.5.7");
    const root = join(antigravityRuntimesRoot(baseDir), `${process.platform}-${process.arch}`);
    expect(await activeAntigravityCli(root)).toEqual(installed);
    expect(readdirSync(join(root, "versions")).filter((name) => name.startsWith(".install-"))).toEqual([]);

    await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).resolves.toEqual(installed);
    await expect(resolveAntigravityRuntime("agy", { PATH: "" }, baseDir)).resolves.toEqual(installed);
    await expect(resolveAntigravityRuntime(undefined, { PATH: "" }, baseDir)).resolves.toEqual(installed);

    await installAntigravityRuntime({ baseDir, fetchImpl, validate, cliRelease: one.asset });
    expect(asked).toEqual([one.asset.url]);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it("moves to a newer release, removes the one it replaced, and never moves back to an older one", async () => {
    const baseDir = folder();
    const [older, newer] = [await release("1.5.6"), await release("1.5.8")];
    const { fetchImpl, asked } = serving([older, newer]);
    const first = await installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: older.asset });
    const second = await installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: newer.asset });
    expect(second.version).toBe("1.5.8");
    // Pruned once the newer one is active and nothing runs the older one (T3 Code 68ea2220c12).
    expect(existsSync(dirname(first.executablePath))).toBe(false);
    if (!WINDOWS) {
      // Published releases are read-only.
      expect(statSync(dirname(second.executablePath)).mode & 0o777).toBe(0o555);
      expect(statSync(second.executablePath).mode & 0o777).toBe(0o555);
    }
    await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).resolves.toMatchObject({ version: "1.5.8" });
    expect((await installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: older.asset })).version).toBe("1.5.8");
    expect(asked).toEqual([older.asset.url, newer.asset.url]);
  });

  it("installs nothing when the bytes do not match the channel's checksum, or come from somewhere else", async () => {
    const baseDir = folder();
    const one = await release("1.5.7");
    const wrong = { asset: one.asset, bytes: Buffer.concat([one.bytes, Buffer.from("x")]) };
    await expect(installAntigravityRuntime({ baseDir, fetchImpl: serving([wrong]).fetchImpl, cliRelease: one.asset }))
      .rejects.toThrow("failed its size or checksum check. Nothing was installed.");
    await expect(installAntigravityRuntime({ baseDir, fetchImpl: serving([one], "https://storage.googleapis.com/another-bucket/cli").fetchImpl, cliRelease: one.asset }))
      .rejects.toThrow("redirected away from Google's release folder");
    await expect(installAntigravityRuntime({ baseDir, fetchImpl: serving([]).fetchImpl, cliRelease: one.asset })).rejects.toThrow("Google download failed (404).");
    await expect(installAntigravityRuntime({ baseDir, cliRelease: null })).rejects.toThrow("Could not find a native Antigravity CLI release.");
    await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).rejects.toThrow(/^The Google Antigravity CLI is not installed yet\. Install it here\.$/u);
    const root = join(antigravityRuntimesRoot(baseDir), `${process.platform}-${process.arch}`);
    expect(existsSync(join(root, "active.json"))).toBe(false);
    expect(readdirSync(join(root, "versions"))).toEqual([]);
  });

  it("leaves the release that was running in place when the new one does not start", async () => {
    const baseDir = folder();
    const [older, newer] = [await release("1.5.6"), await release("1.5.8")];
    const { fetchImpl } = serving([older, newer]);
    await installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: older.asset });
    const validate = vi.fn(async () => { throw new Error("The download did not identify as the expected Google Antigravity ACP release."); });
    await expect(installAntigravityRuntime({ baseDir, fetchImpl, validate, cliRelease: newer.asset })).rejects.toThrow("did not identify");
    await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).resolves.toMatchObject({ version: "1.5.6" });
  });

  it.skipIf(WINDOWS).each([
    ["a second file", { antigravity: "#!/bin/sh\n", extra: "more" }],
    ["another name", { "agy-other": "#!/bin/sh\n" }],
    ["a link", { antigravity: { link: "/bin/sh" } }],
  ] as Array<[string, Record<string, string | { link: string }>]>)("refuses an archive that holds %s", async (_name, members) => {
    const baseDir = folder();
    const bad = await release("1.5.7", members);
    await expect(installAntigravityRuntime({ baseDir, fetchImpl: serving([bad]).fetchImpl, cliRelease: bad.asset }))
      .rejects.toThrow("The Antigravity archive must contain one regular executable.");
  });

  it("moves a computer that has one of the pinned runtime's releases to the native CLI", async () => {
    const pinned = resolveAntigravityReleaseAsset();
    if (!pinned) return;
    const baseDir = folder();
    const earlier = "f".repeat(64);
    const directory = join(antigravityRuntimesRoot(baseDir), `${process.platform}-${process.arch}`, "versions", earlier);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, ".install-complete.json"), JSON.stringify({ sha256: earlier, version: "1.1.1" }));
    const one = await release("1.5.7");
    const { fetchImpl, asked } = serving([one]);
    // The updater offers the move while the pinned release is what is installed.
    expect(await antigravityCliUpdate({ baseDir, now: 1, latest: async () => one.asset })).toBe("1.1.1");
    await expect(installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: one.asset })).resolves.toMatchObject({ harnessPath: null, version: "1.5.7" });
    expect(asked).toEqual([one.asset.url]);
    await expect(resolveAntigravityRuntime("agy", { PATH: "" }, baseDir)).resolves.toMatchObject({ harnessPath: null, version: "1.5.7" });
    expect(await antigravityCliUpdate({ baseDir, now: 2, latest: async () => one.asset })).toBeNull();
  });

  it("surfaces the CLI's own failure: nothing stands in for it, and no other runtime is downloaded", async () => {
    const baseDir = folder();
    const one = await release("1.5.7");
    const { fetchImpl, asked } = serving([]);
    await expect(installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: one.asset })).rejects.toThrow("Google download failed (404).");
    expect(asked).toEqual([one.asset.url]);
    await expect(resolveAntigravityRuntime(undefined, { PATH: "" }, baseDir)).rejects.toThrow(/^The Google Antigravity CLI is not installed yet\. Install it here\.$/u);
  });

  it("offers an update while the CLI in use is older than the channel's, asking the channel at most once an hour", async () => {
    const baseDir = folder();
    const [current, newer] = [await release("1.5.7"), await release("1.5.8")];
    await installAntigravityRuntime({ baseDir, fetchImpl: serving([current]).fetchImpl, cliRelease: current.asset });
    const latest = vi.fn(async () => newer.asset);
    const hour = 60 * 60 * 1000, start = Date.now() + 10 * hour;
    expect(await antigravityCliUpdate({ baseDir, now: start, latest })).toBe("1.5.7");
    // The engine was busy: the next look, minutes later, still finds the update without asking again.
    expect(await antigravityCliUpdate({ baseDir, now: start + 5 * 60_000, latest })).toBe("1.5.7");
    expect(await antigravityCliUpdate({ baseDir, now: start + hour - 1, latest })).toBe("1.5.7");
    expect(latest).toHaveBeenCalledTimes(1);
    expect(await antigravityCliUpdate({ baseDir, now: start + hour, latest: async () => current.asset })).toBeNull();
    // A channel that did not answer is asked again on the next look.
    const silent = vi.fn(async () => null);
    expect(await antigravityCliUpdate({ baseDir, now: start + 2 * hour, latest: silent })).toBeNull();
    expect(await antigravityCliUpdate({ baseDir, now: start + 2 * hour + 1, latest })).toBe("1.5.7");
    expect(await antigravityCliUpdate({ baseDir: folder(), now: start + 4 * hour, latest })).toBeNull();
  });

  it.skipIf(!resolveAntigravityReleaseAsset() || WINDOWS)("never starts the Classic runtime: a computer that has it runs the CLI for every account, and the updater moves it there", async () => {
    const pinned = resolveAntigravityReleaseAsset()!;
    const baseDir = folder();
    // The Classic release, whole: sparse files of the pinned sizes.
    const directory = join(antigravityRuntimesRoot(baseDir), `${process.platform}-${process.arch}`, "versions", pinned.sha256);
    mkdirSync(directory, { recursive: true });
    for (const file of [pinned.executable, pinned.harness]) {
      writeFileSync(join(directory, file.name), "");
      truncateSync(join(directory, file.name), file.bytes);
      chmodSync(join(directory, file.name), 0o755);
    }
    writeFileSync(join(directory, ".install-complete.json"), JSON.stringify({ sha256: pinned.sha256, version: pinned.version, executable: pinned.executable, harness: pinned.harness }));
    for (const cli of ["agy", undefined, "agy_acp_server", "antigravity"]) {
      await expect(resolveAntigravityRuntime(cli, { PATH: "" }, baseDir)).rejects.toThrow(/^The Google Antigravity CLI is not installed yet\. Install it here\.$/u);
    }
    const [current, newer] = [await release("1.5.7"), await release("1.5.8")];
    expect(await antigravityCliUpdate({ baseDir, now: Date.now() + 100 * 60 * 60 * 1000, latest: async () => current.asset })).toBe(pinned.version);
    await installAntigravityRuntime({ baseDir, fetchImpl: serving([current]).fetchImpl, cliRelease: current.asset });
    for (const cli of ["agy", undefined, "agy_acp_server", "AGY_ACP_SERVER", "antigravity"]) {
      await expect(resolveAntigravityRuntime(cli, { PATH: "" }, baseDir)).resolves.toMatchObject({ harnessPath: null, version: "1.5.7" });
    }
    expect(await antigravityCliUpdate({ baseDir, now: Date.now() + 200 * 60 * 60 * 1000, latest: async () => newer.asset })).toBe("1.5.7");
  });

  it("installs a release again when its folder is there but its files are damaged, and clears staging folders an old install left", async () => {
    const baseDir = folder();
    const one = await release("1.5.7");
    const { fetchImpl, asked } = serving([one]);
    const installed = await installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: one.asset });
    const versions = dirname(dirname(installed.executablePath));
    const stale = join(versions, ".install-stale"), recent = join(versions, ".install-recent");
    for (const path of [stale, recent]) mkdirSync(path);
    utimesSync(stale, new Date(Date.now() - 2 * 60 * 60_000), new Date(Date.now() - 2 * 60 * 60_000));
    // Opened up first: a release is published read-only.
    const open = () => { if (!WINDOWS) { chmodSync(dirname(installed.executablePath), 0o755); if (existsSync(installed.executablePath)) chmodSync(installed.executablePath, 0o755); } };
    for (const damage of [() => rmSync(installed.executablePath), () => rmSync(join(dirname(installed.executablePath), ".install-complete.json")), () => writeFileSync(installed.executablePath, "cut short")]) {
      open();
      damage();
      await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).rejects.toThrow(/not installed/u);
      await expect(installAntigravityRuntime({ baseDir, fetchImpl, cliRelease: one.asset })).resolves.toEqual(installed);
      await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).resolves.toEqual(installed);
    }
    expect(asked).toHaveLength(4);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it("fails, and keeps the release in use, when a newer one cannot be installed over a CLI already here", async () => {
    const baseDir = folder();
    const [current, newer] = [await release("1.5.7"), await release("1.5.8")];
    await installAntigravityRuntime({ baseDir, fetchImpl: serving([current]).fetchImpl, cliRelease: current.asset });
    await expect(installAntigravityRuntime({ baseDir, fetchImpl: serving([]).fetchImpl, cliRelease: newer.asset })).rejects.toThrow("Google download failed (404).");
    await expect(installAntigravityRuntime({ baseDir, cliRelease: null })).rejects.toThrow("Could not find a native Antigravity CLI release.");
    await expect(resolveAntigravityRuntime("antigravity", { PATH: "" }, baseDir)).resolves.toMatchObject({ version: "1.5.7" });
  });
});

describe("which Antigravity runtime an account runs", () => {
  it("is the CLI this app installed, whatever the account's path names short of a program of its own", async () => {
    const baseDir = folder();
    const one = await release("1.5.7");
    const installed = await installAntigravityRuntime({ baseDir, fetchImpl: serving([one]).fetchImpl, cliRelease: one.asset });
    for (const cli of ["agy", undefined, "antigravity", "agy_acp_server", "AGY_ACP_SERVER"]) {
      await expect(resolveAntigravityRuntime(cli, { PATH: "" }, baseDir)).resolves.toEqual(installed);
    }
  });

  it.skipIf(WINDOWS)("refuses a CLI older than 1.5.1, installed here or named by a path, which serves only editors on Google's allowlist", async () => {
    const baseDir = folder();
    const old = await release("1.5.0");
    await installAntigravityRuntime({ baseDir, fetchImpl: serving([old]).fetchImpl, cliRelease: old.asset });
    await expect(resolveAntigravityRuntime(undefined, { PATH: "" }, baseDir)).rejects.toThrow(/^Antigravity 1\.5\.0 serves only editors on Google's allowlist\./u);
    const custom = join(folder(), "antigravity");
    writeFileSync(custom, "#!/bin/sh\necho antigravity 1.5.0\n", { mode: 0o755 });
    await expect(resolveAntigravityRuntime(custom, { PATH: "" }, baseDir)).rejects.toThrow(/serves only editors on Google's allowlist/u);
    writeFileSync(custom, "#!/bin/sh\necho antigravity 1.5.1\n", { mode: 0o755 });
    utimesSync(custom, new Date(), new Date(Date.now() + 5_000));
    await expect(resolveAntigravityRuntime(custom, { PATH: "" }, baseDir)).resolves.toMatchObject({ harnessPath: null, version: "1.5.1" });
  });
});

describe("the updater on a machine that still has a Classic release", () => {
  it.skipIf(!resolveAntigravityReleaseAsset() || WINDOWS)("updates only the CLI, from its own channel, and never the Classic runtime", async () => {
    const pinned = resolveAntigravityReleaseAsset()!;
    const baseDir = folder();
    const [current, newer] = [await release("1.5.7"), await release("1.5.8")];
    await installAntigravityRuntime({ baseDir, fetchImpl: serving([current]).fetchImpl, cliRelease: current.asset });
    // A Classic release an earlier app version left, whole enough to count as installed.
    const earlier = "f".repeat(64);
    const directory = join(antigravityRuntimesRoot(baseDir), `${process.platform}-${process.arch}`, "versions", earlier);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, ".install-complete.json"), JSON.stringify({ sha256: earlier, version: "1.1.1" }));

    const { fetchImpl, asked } = serving([newer]);
    const lines: string[] = [];
    const managed = antigravityManagedRuntime({ baseDir, fetchImpl, cliRelease: newer.asset, latest: async () => newer.asset, validate: async () => {} });
    const updater = createEngineUpdater({
      plans: [{ driverKind: "antigravityAgent", name: "Antigravity", pin: { target: pinned.version, minimum: pinned.version }, managed }],
      baseDir, statePath: join(folder(), "state.json"), turnRunning: () => false, log: (line) => lines.push(line), liveCommands: () => [],
      steps: { sweep: async () => {}, npmVersion: () => null, standaloneVersion: () => null },
    });
    await updater.check();
    expect(asked).toEqual([newer.asset.url]);
    expect(lines).toEqual(["Engine update: Antigravity 1.5.7 → 1.5.8"]);
    await expect(resolveAntigravityRuntime("agy", { PATH: "" }, baseDir)).resolves.toMatchObject({ version: "1.5.8" });
    expect(updater.shown("antigravityAgent").autoUpdated?.version).toBe("1.5.8");
  }, 60_000);
});

describe("starting the native CLI", () => {
  it("launches through its acp subcommand with the profile folder, and without a harness", async () => {
    const directory = folder();
    expect(antigravityLaunchArgs({ harnessPath: null }, "/profile")).toEqual(["acp", "--gemini-dir", "/profile", "--app-data-dir", "antigravity-acp"]);
    expect(antigravityLaunchArgs({ harnessPath: "/runtime/localharness_external" }, "/profile", "linux")).toEqual(["--uid="]);
    expect(antigravityLaunchArgs({ harnessPath: "/runtime/localharness_external" }, "/profile", "darwin")).toEqual([]);
    const cli = await prepareAntigravityProfile({ instanceId: "cli", baseDir: directory, runtime: { executablePath: "/cli/antigravity", harnessPath: null, source: "managed", version: "1.5.7" } });
    expect("ANTIGRAVITY_HARNESS_PATH" in cli.environment).toBe(false);
    expect(cli.environment.GEMINI_HOME).toBe(cli.directory);
    const pair = await prepareAntigravityProfile({ instanceId: "pair", baseDir: directory, runtime: { executablePath: "/r/agy_acp_server.par", harnessPath: "/r/localharness_external", source: "managed", version: "1.4.3" } });
    expect(pair.environment.ANTIGRAVITY_HARNESS_PATH).toBe("/r/localharness_external");
  });

  it("knows the CLI by its names and by the name it gives itself", () => {
    for (const name of ["antigravity", "/usr/local/bin/antigravity", "C:\\Tools\\Antigravity.exe"]) expect(isAntigravityCliName(name)).toBe(true);
    for (const name of ["agy", "/opt/homebrew/bin/agy", "C:\\Tools\\agy.exe", "agy.cmd", "agy_acp_server.par", "antigravity-acp", "/antigravity/custom"]) expect(isAntigravityCliName(name)).toBe(false);
    const initialized = (name: string) => ({
      protocolVersion: 1, agentInfo: { name, version: "1.5.7" }, authMethods: [{ id: "oauth-personal" }],
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, auth: { logout: {} } },
    });
    expect(isValidAntigravityInitializeResult(initialized("Antigravity ACP Server"), "1.5.7", true)).toBe(true);
    expect(isValidAntigravityInitializeResult(initialized("antigravity-acp"), "1.5.7", true)).toBe(false);
    expect(isValidAntigravityInitializeResult(initialized("Antigravity ACP Server"), "1.5.7")).toBe(false);
    expect(isValidAntigravityInitializeResult(initialized("Antigravity ACP Server"), "1.5.8", true)).toBe(false);
  });

  it("stays in default where the pinned runtime would be in yolo or auto_edit", () => {
    expect(["yolo", "auto_edit", "default", "plan"].map(antigravityCliSessionMode)).toEqual(["default", "default", "default", "plan"]);
  });

  it("steers with a second prompt from 1.5.0 on, by the version initialize reports", () => {
    const at = (version: unknown, name = "Antigravity ACP Server") => antigravitySteersWithPrompt({ agentInfo: { name, version } });
    expect(["1.5.0", "1.5.25", "v1.6.0", "2.0.0"].map((version) => at(version))).toEqual([true, true, true, true]);
    expect(["1.4.9", "test", "", undefined, 15, "agy_acp_server_1.5.2"].map((version) => at(version))).toEqual([false, false, false, false, false, false]);
    // The packaged server restarts its reply on a second prompt, whatever version it reports.
    expect(at("1.5.2", "antigravity-acp")).toBe(false);
    expect(antigravitySteersWithPrompt(null)).toBe(false);
  });
});

describe.skipIf(WINDOWS)("a native CLI set as the engine's own path", () => {
  /** A program named `antigravity` that answers as the fake runtime does. */
  function cli(): { directory: string; executable: string; dump: string } {
    const directory = folder();
    const executable = join(directory, "antigravity");
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_ACP)} "$@"\n`);
    chmodSync(executable, 0o755);
    return { directory, executable, dump: join(directory, "dump.json") };
  }

  async function create(instanceId: string, executable: string, environment: Record<string, string>) {
    ensureDirs();
    const instance = await AntigravityDriver.create({
      instanceId, displayName: "Antigravity", enabled: true, config: { cli: executable, fullAuto: false },
      environment: { FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-3.8-flash", FAKE_ACP_AGENT_NAME: "Antigravity ACP Server", FAKE_ACP_VERSION: "1.5.7", ...environment },
    });
    instances.push(instance);
    return instance;
  }

  it("is taken as the CLI only from 1.5.0 on, and a saved agy path is never started", async () => {
    const fake = cli();
    await expect(resolveAntigravityRuntime(fake.executable, { ...process.env, FAKE_ACP_VERSION: "1.5.7" }))
      .resolves.toEqual({ executablePath: fake.executable, harnessPath: null, source: "override", version: "1.5.7" });
    const old = cli();
    await expect(resolveAntigravityRuntime(old.executable, { ...process.env, FAKE_ACP_VERSION: "antigravity 1.4.9" }, folder()))
      .rejects.toThrow(/custom Antigravity ACP executable/u);
    const directory = folder(), started = join(directory, "started"), legacy = join(directory, "agy");
    writeFileSync(legacy, `#!/bin/sh\ntouch ${JSON.stringify(started)}\necho 1.5.7\n`);
    chmodSync(legacy, 0o755);
    await expect(resolveAntigravityRuntime(legacy, { PATH: "" }, folder())).rejects.toThrow();
    expect(existsSync(started)).toBe(false);
  });

  it("is asked its version without the server's, the workspace's or a provider's credentials", async () => {
    const directory = folder(), seen = join(directory, "env"), program = join(directory, "antigravity");
    writeFileSync(program, `#!/bin/sh\n/usr/bin/env > ${JSON.stringify(seen)}\necho 1.5.7\n`);
    chmodSync(program, 0o755);
    await expect(resolveAntigravityRuntime(program, { PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "provider-key", OMB_CLOUD_TOKEN: "control-plane", anthropic_api_key: "lower-provider", xai_api_key: "lower-workspace", KEEP_ME: "kept" }, folder()))
      .resolves.toMatchObject({ harnessPath: null, version: "1.5.7" });
    const env = readFileSync(seen, "utf8");
    expect(env).toContain("KEEP_ME=kept");
    expect(env).not.toMatch(/provider-key|control-plane|lower-provider|lower-workspace/u);
  });

  it("is not started for its version from a folder the bots can write", async () => {
    const directory = folder(), started = join(directory, "started"), program = join(directory, "antigravity");
    writeFileSync(program, `#!/bin/sh\ntouch ${JSON.stringify(started)}\necho 1.5.7\n`);
    chmodSync(program, 0o755);
    distrustHomePrograms(directory);
    try {
      await expect(resolveAntigravityRuntime(program, { PATH: "" }, folder())).rejects.toThrow("is in a folder the bots can write");
      expect(existsSync(started)).toBe(false);
    } finally {
      distrustHomePrograms(null);
    }
    await expect(resolveAntigravityRuntime(program, { PATH: "" }, folder())).resolves.toMatchObject({ harnessPath: null, version: "1.5.7" });
  });

  it("passes the check a download gets, by the name and version it reports", async () => {
    const fake = cli();
    vi.stubEnv("FAKE_ACP_AUTH_METHOD", "oauth-personal");
    vi.stubEnv("FAKE_ACP_AGENT_NAME", "Antigravity ACP Server");
    vi.stubEnv("FAKE_ACP_AGENT_VERSION", "1.5.7");
    const runtime = { executablePath: fake.executable, harnessPath: null, source: "managed" as const, version: "1.5.7" };
    await expect(validateAntigravityRuntime(runtime, "1.5.7")).resolves.toBeUndefined();
    await expect(validateAntigravityRuntime(runtime, "1.5.8")).rejects.toThrow("did not identify as the expected Google Antigravity ACP release");
  }, 60_000);

  it("runs a Full access turn in default mode, started through acp with our own client name", async () => {
    const fake = cli();
    const instance = await create("antigravity-cli-full", fake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: fake.dump });
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "cli-full", text: "hello", approvalMode: "full", cwd: fake.directory });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const prompts = readFileSync(`${fake.dump}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(prompts.at(-1)).toMatchObject({ mode: "default" });
    const launch = JSON.parse(readFileSync(fake.dump, "utf8"));
    expect(launch.argv.slice(0, 2)).toEqual(["acp", "--gemini-dir"]);
    expect(launch.argv.slice(3)).toEqual(["--app-data-dir", "antigravity-acp"]);
    expect(launch.env.ANTIGRAVITY_HARNESS_PATH).toBeUndefined();
    expect(JSON.parse(readFileSync(`${fake.dump}.initialize.json`, "utf8")).clientInfo).toEqual({ name: "openmausbot", version: "0.0.0" });
  }, 90_000);

  // The CLI refuses every read under its app-data folder, so a skill staged there could never be read.
  it("stages a turn's skills outside the CLI's app-data folder, from the first turn on", async () => {
    const fake = cli();
    const skill = join(fake.directory, "skills", "report");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "Reviewed instructions");
    const instance = await create("antigravity-cli-skills", fake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: fake.dump, FAKE_ACP_DUMP_PROMPT: "1" });
    const recorder = recordEvents(instance.adapter);
    const file = join(skill, "SKILL.md");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "cli-skills", text: "Read " + JSON.stringify(file), skillFiles: [file], approvalMode: "full", cwd: fake.directory });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    const staged = JSON.parse((JSON.parse(readFileSync(`${fake.dump}.prompt.json`, "utf8"))[0].text as string).slice(5)) as string;
    const profile = realpathSync.native(JSON.parse(readFileSync(fake.dump, "utf8")).argv[2] as string);
    expect(dirname(dirname(staged))).toBe(join(profile, "omb-skills"));
    expect(readFileSync(staged, "utf8")).toBe("Reviewed instructions");
  }, 90_000);

  describe("a message sent during a turn", () => {
    const gateOf = (fake: { directory: string }) => join(fake.directory, "finish.gate");
    async function running(version: string) {
      const fake = cli();
      const rpc = join(fake.directory, "rpc.jsonl");
      const instance = await create(`antigravity-cli-steer-${version}`, fake.executable, {
        FAKE_ACP_MODES: "default,plan", FAKE_ACP_MODE: "agy-steer", FAKE_ACP_AGENT_VERSION: version, FAKE_ACP_GATE_FILE: gateOf(fake), FAKE_ACP_RPC_APPEND_FILE: rpc,
      });
      const recorder = recordEvents(instance.adapter);
      const threadId = `cli-steer-${version}`;
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "Build the report.", cwd: fake.directory });
      await recorder.until((event) => event.turnId === turnId && event.type === "content.delta" && event.delta.includes("working"));
      const methods = () => existsSync(rpc) ? readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line).method as string) : [];
      const reply = () => recorder.events.flatMap((event) => event.turnId === turnId && event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []);
      const finished = () => {
        writeFileSync(gateOf(fake), "finish");
        return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      };
      return { instance, threadId, methods, reply, finished };
    }

    it("joins the running turn on 1.5.0 or later: the running prompt ends, and the steer's own prompt ends the run", async () => {
      const turn = await running("1.5.7");
      expect(turn.instance.adapter.steer).toBeTypeOf("function");
      expect(await turn.instance.adapter.steer!(turn.threadId, "  Use the March figures.  ")).toBe("steered");
      for (let tries = 0; !turn.methods().includes("session/prompt.steer"); tries += 1) {
        if (tries > 200) throw new Error("the CLI never received the steer");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await turn.finished()).toMatchObject({ ok: true });
      expect(turn.reply().join("")).toContain("done; steered: Use the March figures.");
      expect(await turn.instance.adapter.steer!(turn.threadId, "too late")).toBe("refused");
    }, 90_000);

    it("steers an attached picture into the running turn as an image block", async () => {
      const fake = cli();
      const imagePath = join(fake.directory, "shot.png");
      const bytes = Buffer.from("steer-png");
      writeFileSync(imagePath, bytes);
      const rpc = join(fake.directory, "rpc.jsonl");
      const instance = await create("antigravity-cli-steer-image", fake.executable, {
        FAKE_ACP_MODES: "default,plan", FAKE_ACP_MODE: "agy-steer", FAKE_ACP_AGENT_VERSION: "1.5.7",
        FAKE_ACP_GATE_FILE: gateOf(fake), FAKE_ACP_RPC_APPEND_FILE: rpc,
        FAKE_ACP_IMAGE_CAPABILITY: "1", FAKE_ACP_DUMP: fake.dump, FAKE_ACP_DUMP_PROMPT: "1",
      });
      const recorder = recordEvents(instance.adapter);
      const threadId = "cli-steer-image";
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "Build the report.", cwd: fake.directory });
      await recorder.until((event) => event.turnId === turnId && event.type === "content.delta" && event.delta.includes("working"));
      expect(instance.adapter.capabilities.steerImages).toBe(true);
      const text = `look\n\n<attached-file path="${imagePath}" name="shot.png" />`;
      expect(await instance.adapter.steer!(threadId, text, [{ path: imagePath, mime: "image/png", bytes: bytes.length }])).toBe("steered");
      const methods = () => existsSync(rpc) ? readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line).method as string) : [];
      for (let tries = 0; !methods().includes("session/prompt.steer"); tries += 1) {
        if (tries > 200) throw new Error("the CLI never received the picture steer");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(JSON.parse(readFileSync(`${fake.dump}.prompt.json`, "utf8"))).toEqual([
        { type: "text", text: text.trim() },
        { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      ]);
      writeFileSync(gateOf(fake), "finish");
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    }, 90_000);

    it("is refused, and waits for the next turn, on a CLI whose initialize names no release", async () => {
      const turn = await running("test");
      expect(await turn.instance.adapter.steer!(turn.threadId, "Use the March figures.")).toBe("refused");
      expect(await turn.finished()).toMatchObject({ ok: true });
      expect(turn.methods()).not.toContain("session/prompt.steer");
      expect(turn.reply().join("")).not.toContain("steered");
    }, 90_000);
  });

  it.each([
    { name: "Antigravity ACP Server", own: "url" },
    { name: "antigravity-acp", own: "stdio" },
    { name: "Google Antigravity", own: "stdio" },
  ])("gives the native CLI OpenMausBot's own servers by URL in session/new, where its ~5 s MCP preload cannot miss them ($name: $own)", async ({ name, own }) => {
    const fake = cli();
    const instance = await create(`antigravity-cli-mcp-${own}-${name.length}`, fake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: fake.dump, FAKE_ACP_AGENT_NAME: name });
    const recorder = recordEvents(instance.adapter);
    const harness = "http://127.0.0.1:8799";
    const agents = { command: process.execPath, args: ["/app/dist-server/agents-proxy.js"], env: { OMB_HARNESS_URL: harness, OMB_COMMS_TOKEN: "synthetic-comms", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1" } };
    const browser = { command: process.execPath, args: ["/app/dist-server/harness-mcp-proxy.js", "browser"], env: { OMB_HARNESS_URL: harness, OMB_MCP_TOKEN_BROWSER: "synthetic-browser-capability" } };
    const composio = { command: process.execPath, args: ["/app/dist-server/connector-proxy.js"], env: { OMB_CONNECTOR_UPSTREAM_URL: "https://connectors.invalid/mcp" } };
    const notes = { command: process.execPath, args: ["/tmp/notes-mcp.js"], env: {} };
    const { turnId } = await instance.adapter.sendTurn({ threadId: `cli-mcp-${own}-${name.length}`, text: "hello", cwd: fake.directory, integrations: { agents, composio, browser, custom: { notes } } });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    // Under a schema profile (the native CLI carries the Gemini engine's) the person's stdio server goes through the MCP gate.
    const sent = JSON.parse(readFileSync(`${fake.dump}.mcp.json`, "utf8")) as Array<{ name: string; type?: string; url?: string; command?: string; args?: string[]; env?: Array<{ name: string; value: string }> }>;
    expect(sent.map((server) => server.name)).toEqual(["agents", "browser", "notes", "composio"]);
    const byName = Object.fromEntries(sent.map((server) => [server.name, server])) as Record<string, { command?: string; args?: string[]; env?: Array<{ name: string; value: string }> }>;
    if (own === "url") {
      expect(byName.agents).toMatchObject({ type: "http", url: `${harness}/api/internal/mcp-http/agents` });
      // With its share of the CLI's session-wide tool budget.
      expect(byName.browser).toEqual({ type: "http", name: "browser", url: `${harness}/api/internal/mcp-http/browser`,
        headers: [{ name: "authorization", value: "Bearer synthetic-browser-capability" }, { name: "x-omb-tool-share", value: expect.stringMatching(/^listShare:\d+$/) }] });
    } else {
      expect(byName.agents).toMatchObject({ command: process.execPath, args: agents.args });
      expect(byName.browser).toMatchObject({ command: process.execPath, args: browser.args });
      expect(JSON.stringify([byName.agents, byName.browser])).not.toContain("listShare:");
    }
    expect(byName.composio).toMatchObject({ command: process.execPath, args: composio.args });
    expect(byName.notes!.command).toBe(process.execPath);
    expect(byName.notes!.args![0]).toContain("mcp-gate");
    const upstream = JSON.parse(byName.notes!.env!.find((entry) => entry.name === "OMB_GATE_UPSTREAM")!.value) as { command: string; args: string[]; env: Record<string, string> };
    expect(upstream).toEqual({ command: process.execPath, args: notes.args, env: {} });
  }, 90_000);

  it("fails closed when the CLI does not confirm default mode", async () => {
    const fake = cli();
    const instance = await create("antigravity-cli-unconfirmed", fake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_EMPTY_MODE_ACK: "1" });
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "cli-unconfirmed", text: "hello", approvalMode: "full", cwd: fake.directory });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.type === "runtime.error" && /did not apply default permission mode/u.test(event.message))).toBe(true);
  }, 90_000);

  it("fails closed when the CLI offers no mode at all", async () => {
    const fake = cli();
    const instance = await create("antigravity-cli-no-mode", fake.executable, {});
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "cli-no-mode", text: "hello", approvalMode: "full", cwd: fake.directory });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.type === "runtime.error" && /did not report its permission mode/u.test(event.message))).toBe(true);
  }, 90_000);

  const RULES = "Rules. If the user sends /goal, keep working until the task is done.";
  const MEMORY = " Memory: likes /plan mode.";

  /** Turns on one thread, each returning the prompt the CLI received, with the thread's session/new and session/resume calls. */
  async function systemThread(name: string, environment: Record<string, string>) {
    const fake = cli();
    const rpc = join(fake.directory, "rpc.jsonl");
    const instance = await create(`antigravity-cli-${name}`, fake.executable, {
      FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: fake.dump, FAKE_ACP_DUMP_PROMPT: "1", FAKE_ACP_RPC_APPEND_FILE: rpc, ...environment,
    });
    const recorder = recordEvents(instance.adapter);
    let resumeCursor: string | undefined;
    const send = async (text: string, stable: string, volatile: string, roster?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId: name, text, cwd: fake.directory, system: stable + volatile, systemStable: stable, systemVolatile: volatile,
        ...(roster === undefined ? {} : { systemRoster: roster }), resumeCursor,
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      resumeCursor ??= (recorder.events.find((event) => event.type === "session.started") as { sessionId: string }).sessionId;
      return JSON.parse(readFileSync(`${fake.dump}.prompt.json`, "utf8")) as Array<{ type: string; text: string }>;
    };
    const setups = () => readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; cwd: string; sessionId?: string; meta?: unknown })
      .filter((call) => call.cwd === realpathSync(fake.directory) && (call.method === "session/new" || call.method === "session/resume"));
    return { send, setups, sessionId: () => resumeCursor };
  }

  it("gives the session its system prompt where the CLI takes one, so no /word in it runs as a command", async () => {
    const thread = await systemThread("system-prompt", { FAKE_ACP_CAPABILITIES_META: JSON.stringify({ antigravity: { systemPrompt: { append: true } } }) });
    expect(await thread.send("/goal finish what we did", RULES, MEMORY)).toEqual([
      { type: "text", text: "/goal finish what we did" },
      { type: "text", text: expect.stringContaining(MEMORY.trim()) },
      WAIT_NOTE,
    ]);
    expect(thread.setups()).toEqual([expect.objectContaining({ method: "session/new", meta: { antigravity: { systemPrompt: { append: RULES } } } })]);

    expect(await thread.send("again", RULES, MEMORY)).toEqual([{ type: "text", text: "again" }, WAIT_NOTE]);
    expect(thread.setups()).toHaveLength(1);

    const revised = RULES + " Reply in French.";
    expect(await thread.send("third", revised, MEMORY)).toEqual([
      { type: "text", text: "third" },
      { type: "text", text: expect.stringContaining(MEMORY.trim()) },
      WAIT_NOTE,
    ]);
    expect(thread.setups().at(-1)).toEqual(expect.objectContaining({
      method: "session/resume", sessionId: thread.sessionId(), meta: { antigravity: { systemPrompt: { append: revised } } },
    }));
  }, 90_000);

  it("delivers team roster changes in the turn note without resuming or replacing the live session", async () => {
    const thread = await systemThread("system-prompt-roster", { FAKE_ACP_CAPABILITIES_META: JSON.stringify({ antigravity: { systemPrompt: { append: true } } }) });
    const rosterOne = "\nTeam roster: Alice.";
    const rosterTwo = "\nTeam roster: Alice, Bob.";

    const first = await thread.send("hello", RULES + rosterOne, MEMORY, rosterOne);
    expect(first).toEqual([
      { type: "text", text: "hello" },
      { type: "text", text: expect.stringContaining("Team roster: Alice.") },
      WAIT_NOTE,
    ]);
    expect(first[1].text).toContain(MEMORY.trim());
    expect(thread.setups()).toEqual([expect.objectContaining({ method: "session/new", meta: { antigravity: { systemPrompt: { append: RULES } } } })]);

    expect(await thread.send("same", RULES + rosterOne, MEMORY, rosterOne)).toEqual([{ type: "text", text: "same" }, WAIT_NOTE]);
    expect(thread.setups()).toHaveLength(1);

    const updated = await thread.send("added bob", RULES + rosterTwo, MEMORY, rosterTwo);
    expect(updated).toEqual([
      { type: "text", text: "added bob" },
      { type: "text", text: expect.stringContaining("Team roster: Alice, Bob.") },
      WAIT_NOTE,
    ]);
    expect(updated[1].text).not.toContain(MEMORY.trim());
    expect(thread.setups()).toHaveLength(1);

    const cleared = await thread.send("alone", RULES, MEMORY, "");
    expect(cleared).toEqual([
      { type: "text", text: "alone" },
      { type: "text", text: expect.stringContaining("has no members now") },
      WAIT_NOTE,
    ]);
    expect(thread.setups()).toHaveLength(1);

    expect(await thread.send("still alone", RULES, MEMORY, "")).toEqual([{ type: "text", text: "still alone" }, WAIT_NOTE]);
    expect(thread.setups()).toHaveLength(1);
  }, 90_000);

  it("keeps the system prompt in the text for a CLI that does not say it takes one", async () => {
    const thread = await systemThread("system-in-text", {});
    const [first, ...rest] = await thread.send("hello", RULES, MEMORY);
    expect(first.text).toBe(`${RULES}${MEMORY}\n\nhello`);
    expect(rest).toEqual([WAIT_NOTE]);
    expect(thread.setups()).toEqual([expect.not.objectContaining({ meta: expect.anything() })]);
  }, 90_000);

  /** One turn at `approvalMode` whose runtime asks about `toolCall`; a card that opens is denied. */
  async function asked(name: string, approvalMode: "edits" | "full", toolCall: (directory: string) => object, approvalNow?: "ask") {
    const fake = cli();
    const answer = join(fake.directory, "answer");
    const instance = await create(`antigravity-cli-${name}`, fake.executable, {
      FAKE_ACP_MODES: "default,plan", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_ANSWER: answer,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(toolCall(fake.directory)),
    });
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: name, text: "hello", approvalMode, cwd: fake.directory, ...(approvalNow ? { approvalModeNow: () => approvalNow } : {}) });
    const first = await recorder.until((event) => event.turnId === turnId && (event.type === "request.opened" || event.type === "turn.completed"));
    if (first.type === "request.opened") await instance.adapter.respondToRequest(name, (first as { requestId: string }).requestId, { behavior: "deny" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const opened = recorder.events.find((event) => event.type === "request.opened") as { commandLine?: string } | undefined;
    return { card: opened !== undefined, commandLine: opened?.commandLine, answer: readFileSync(answer, "utf8") };
  }

  describe("profile MCP server readiness", () => {
    function cliWithLogPort(port: number, csrfToken?: string): { directory: string; executable: string; dump: string } {
      const directory = folder();
      const executable = join(directory, "antigravity");
      const writeDaemonScript = csrfToken
        ? `
  if [ "$prev" = "--gemini-dir" ]; then
    mkdir -p "$arg/antigravity-acp/daemon"
    printf '%s' ${JSON.stringify(JSON.stringify({ httpPort: port, csrfToken }))} > "$arg/antigravity-acp/daemon/cli_${port}.json"
  fi`
        : "";
      writeFileSync(
        executable,
        `#!/bin/sh
prev=""
for arg in "$@"; do
  if [ "$prev" = "--log-file" ]; then
    printf '%s\\n' "I1219 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${port} for HTTP" > "$arg"
  fi${writeDaemonScript}
  prev="$arg"
done
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_ACP)} "$@"
`,
      );
      chmodSync(executable, 0o755);
      return { directory, executable, dump: join(directory, "dump.json") };
    }

    it("waits on turn 1 before session/prompt, reuses the pooled process on turn 2 without re-polling, and waits again on respawn while cleaning up exited log files", async () => {
      let ready = false;
      const polls: string[] = [];
      let notifyFirstPoll: (() => void) | null = null;
      const nextPoll = () => new Promise<void>((resolve) => { notifyFirstPoll = resolve; });

      const server = createServer((req, res) => {
        polls.push(req.url ?? "");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          states: [
            {
              spec: { serverName: "slow" },
              status: ready ? "MCP_SERVER_STATUS_READY" : "MCP_SERVER_STATUS_PENDING",
            },
          ],
        }));
        const resolve = notifyFirstPoll;
        notifyFirstPoll = null;
        resolve?.();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP server address");

      const instanceId = `antigravity-cli-mcp-ready-${Date.now()}`;
      const profileDir = antigravityProfileDirectory(instanceId);
      scratch.push(profileDir);
      mkdirSync(join(profileDir, "config"), { recursive: true });
      writeFileSync(
        join(profileDir, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { slow: { command: "x" }, off: { command: "x", disabled: true } } }),
      );

      try {
        const fake = cliWithLogPort(address.port);
        const rpc = join(fake.directory, "rpc.jsonl");
        const instance = await create(instanceId, fake.executable, {
          FAKE_ACP_MODES: "default,plan",
          FAKE_ACP_DUMP: fake.dump,
          FAKE_ACP_RPC_APPEND_FILE: rpc,
        });
        const recorder = recordEvents(instance.adapter);
        const threadId = "cli-mcp-ready";
        const readMethods = () => existsSync(rpc)
          ? readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line).method as string)
          : [];

        // Turn 1: waits for GetMcpServerStates before sending session/prompt.
        const turn1Poll = nextPoll();
        const turn1 = await instance.adapter.sendTurn({ threadId, text: "turn 1", approvalMode: "full", cwd: fake.directory });
        await turn1Poll;
        expect(polls[0]).toBe("/exa.language_server_pb.LanguageServerService/GetMcpServerStates");
        expect(readMethods()).not.toContain("session/prompt");

        ready = true;
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn1.turnId)).toMatchObject({ ok: true });
        expect(polls.length).toBeGreaterThanOrEqual(2);
        expect(readMethods().filter((method) => method === "session/prompt")).toHaveLength(1);

        const launch1 = JSON.parse(readFileSync(fake.dump, "utf8")) as { argv: string[]; pid: number };
        const logFlagIndex1 = launch1.argv.indexOf("--log-file");
        expect(logFlagIndex1).toBeGreaterThan(-1);
        const logFile1 = launch1.argv[logFlagIndex1 + 1]!;
        expect(realpathSync.native(dirname(logFile1))).toBe(join(realpathSync.native(profileDir), "antigravity-acp", "logs"));
        expect(existsSync(logFile1)).toBe(true);

        // Turn 2: reuses the pooled process without respawning or re-polling.
        const pollsAfterTurn1 = polls.length;
        const turn2 = await instance.adapter.sendTurn({ threadId, text: "turn 2", approvalMode: "full", cwd: fake.directory });
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn2.turnId)).toMatchObject({ ok: true });
        const launch2 = JSON.parse(readFileSync(fake.dump, "utf8")) as { argv: string[]; pid: number };
        expect(launch2.pid).toBe(launch1.pid);
        expect(polls.length).toBe(pollsAfterTurn1);
        expect(readdirSync(join(profileDir, "antigravity-acp", "logs"))).toHaveLength(1);

        // Turn 3 (sessionReset): respawns on a fresh log file, waits again, and cleans up the exited log file.
        ready = false;
        const turn3Poll = nextPoll();
        const turn3 = await instance.adapter.sendTurn({ threadId, text: "turn 3", approvalMode: "full", cwd: fake.directory, sessionReset: true });
        await turn3Poll;
        expect(polls.length).toBeGreaterThan(pollsAfterTurn1);
        expect(readMethods().filter((method) => method === "session/prompt")).toHaveLength(2);

        ready = true;
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn3.turnId)).toMatchObject({ ok: true });
        const launch3 = JSON.parse(readFileSync(fake.dump, "utf8")) as { argv: string[]; pid: number };
        const logFile2 = launch3.argv[launch3.argv.indexOf("--log-file") + 1]!;
        expect(launch3.pid).not.toBe(launch1.pid);
        expect(logFile2).not.toBe(logFile1);

        for (let tries = 0; existsSync(logFile1) && tries < 40; tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(existsSync(logFile1)).toBe(false);

        await instance.dispose();
        for (let tries = 0; existsSync(logFile2) && tries < 40; tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(existsSync(logFile2)).toBe(false);
      } finally {
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
      }
    }, 90_000);

    it("authenticates GetMcpServerStates with x-codeium-csrf-token from the profile daemon file", async () => {
      const expectedToken = "native-cli-csrf-token";
      let ready = false;
      const seenTokens: Array<string | string[] | undefined> = [];
      let notifyFirstPoll: (() => void) | null = null;
      const firstPoll = new Promise<void>((resolve) => { notifyFirstPoll = resolve; });

      const server = createServer((req, res) => {
        const token = req.headers["x-codeium-csrf-token"];
        seenTokens.push(token);
        if (token !== expectedToken) {
          res.statusCode = 401;
          res.end("unauthorized");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          states: [
            {
              spec: { serverName: "slow" },
              status: ready ? "MCP_SERVER_STATUS_READY" : "MCP_SERVER_STATUS_PENDING",
            },
          ],
        }));
        const resolve = notifyFirstPoll;
        notifyFirstPoll = null;
        resolve?.();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP server address");

      const instanceId = `antigravity-cli-mcp-csrf-${Date.now()}`;
      const profileDir = antigravityProfileDirectory(instanceId);
      scratch.push(profileDir);
      mkdirSync(join(profileDir, "config"), { recursive: true });
      writeFileSync(
        join(profileDir, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
      );

      try {
        const fake = cliWithLogPort(address.port, expectedToken);
        const rpc = join(fake.directory, "rpc.jsonl");
        const instance = await create(instanceId, fake.executable, {
          FAKE_ACP_MODES: "default,plan",
          FAKE_ACP_DUMP: fake.dump,
          FAKE_ACP_RPC_APPEND_FILE: rpc,
        });
        const recorder = recordEvents(instance.adapter);
        const readMethods = () => existsSync(rpc)
          ? readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line).method as string)
          : [];

        const turn = await instance.adapter.sendTurn({ threadId: "cli-mcp-csrf", text: "hi", approvalMode: "full", cwd: fake.directory });
        await firstPoll;
        expect(seenTokens[0]).toBe(expectedToken);
        expect(readMethods()).not.toContain("session/prompt");

        ready = true;
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId)).toMatchObject({ ok: true });
        expect(seenTokens.length).toBeGreaterThanOrEqual(2);
        expect(seenTokens.every((token) => token === expectedToken)).toBe(true);
        await instance.dispose();
      } finally {
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
      }
    }, 90_000);

    it("omits --log-file when the profile configures no enabled MCP servers", async () => {
      const instanceId = `antigravity-cli-no-mcp-${Date.now()}`;
      const profileDir = antigravityProfileDirectory(instanceId);
      scratch.push(profileDir);
      mkdirSync(join(profileDir, "config"), { recursive: true });
      writeFileSync(
        join(profileDir, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { disabledOnly: { command: "x", disabled: true } } }),
      );

      const fake = cli();
      const instance = await create(instanceId, fake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: fake.dump });
      const recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ threadId: "cli-no-mcp", text: "hi", approvalMode: "full", cwd: fake.directory });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      const launch = JSON.parse(readFileSync(fake.dump, "utf8")) as { argv: string[] };
      expect(launch.argv).not.toContain("--log-file");
      expect(existsSync(join(profileDir, "antigravity-acp", "logs"))).toBe(false);
    }, 90_000);

    it("omits --log-file when botBox isolates child networking or when logs is a symlink", async () => {
      const boxedId = `antigravity-cli-boxed-${Date.now()}`;
      const boxedProfile = antigravityProfileDirectory(boxedId);
      scratch.push(boxedProfile);
      mkdirSync(join(boxedProfile, "config"), { recursive: true });
      writeFileSync(
        join(boxedProfile, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
      );
      const boxedFake = cli();
      const boxSpy = vi.spyOn(botBox, "enabled").mockReturnValue(true);
      try {
        const instance = await create(boxedId, boxedFake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: boxedFake.dump });
        const recorder = recordEvents(instance.adapter);
        const { turnId } = await instance.adapter.sendTurn({ threadId: "cli-boxed", text: "hi", approvalMode: "full", cwd: boxedFake.directory });
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
        const launch = JSON.parse(readFileSync(boxedFake.dump, "utf8")) as { argv: string[] };
        expect(launch.argv).not.toContain("--log-file");
        expect(existsSync(join(boxedProfile, "antigravity-acp", "logs"))).toBe(false);
      } finally {
        boxSpy.mockRestore();
      }

      const linkedId = `antigravity-cli-symlink-logs-${Date.now()}`;
      const linkedProfile = antigravityProfileDirectory(linkedId);
      const outside = mkdtempSync(join(tmpdir(), "omb-ag-outside-"));
      scratch.push(linkedProfile, outside);
      mkdirSync(join(linkedProfile, "config"), { recursive: true });
      mkdirSync(join(linkedProfile, "antigravity-acp"), { recursive: true });
      writeFileSync(
        join(linkedProfile, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
      );
      symlinkSync(outside, join(linkedProfile, "antigravity-acp", "logs"), process.platform === "win32" ? "junction" : "dir");

      const linkedFake = cli();
      const linkedInstance = await create(linkedId, linkedFake.executable, { FAKE_ACP_MODES: "default,plan", FAKE_ACP_DUMP: linkedFake.dump });
      const linkedRecorder = recordEvents(linkedInstance.adapter);
      const linkedTurn = await linkedInstance.adapter.sendTurn({ threadId: "cli-linked", text: "hi", approvalMode: "full", cwd: linkedFake.directory });
      expect(await linkedRecorder.until((event) => event.type === "turn.completed" && event.turnId === linkedTurn.turnId)).toMatchObject({ ok: true });
      const linkedLaunch = JSON.parse(readFileSync(linkedFake.dump, "utf8")) as { argv: string[] };
      expect(linkedLaunch.argv).not.toContain("--log-file");
      expect(readdirSync(outside)).toEqual([]);
    }, 90_000);
  });

  it("answers a file edit inside the turn's folder itself on Auto-accept edits", async () => {
    expect(await asked("edits-inside", "edits", (directory) => ({ kind: "edit", title: "Edit notes.md", locations: [{ path: join(directory, "notes.md") }] })))
      .toEqual({ card: false, commandLine: undefined, answer: "allow-once" });
    expect(await asked("edits-new-folder", "edits", (directory) => ({ kind: "edit", title: "Edit", locations: [{ path: join(directory, "new", "deep", "notes.md") }] })))
      .toMatchObject({ card: false, answer: "allow-once" });
  }, 90_000);

  it("asks about a file edit on a turn whose level was lowered to Ask after it began", async () => {
    expect(await asked("edits-lowered", "edits", (directory) => ({ kind: "edit", title: "Edit notes.md", locations: [{ path: join(directory, "notes.md") }] }), "ask"))
      .toMatchObject({ card: true, answer: "reject" });
  }, 90_000);

  it.each([
    ["a command", () => ({ kind: "execute", rawInput: { command: "echo hi" }, title: "echo hi" })],
    ["an edit that names a command", (directory: string) => ({ kind: "edit", rawInput: { CommandLine: "rm -rf ~" }, locations: [{ path: join(directory, "notes.md") }] })],
    ["an edit that names a command the other way", (directory: string) => ({ kind: "edit", rawInput: { command: "echo hi" }, locations: [{ path: join(directory, "notes.md") }] })],
    ["an edit outside the turn's folder", (directory: string) => ({ kind: "edit", locations: [{ path: join(directory, "..", "elsewhere.md") }] })],
    ["an edit of the folder next door", (directory: string) => ({ kind: "edit", locations: [{ path: `${directory}-other/notes.md` }] })],
    ["an edit with one place inside and one outside", (directory: string) => ({ kind: "edit", locations: [{ path: join(directory, "notes.md") }, { path: "/etc/hosts" }] })],
    ["an edit through a link that leaves the folder", (directory: string) => { symlinkSync(tmpdir(), join(directory, "out")); return { kind: "edit", locations: [{ path: join(directory, "out", "notes.md") }] }; }],
    ["an edit that gives no place", () => ({ kind: "edit", title: "Edit notes.md" })],
    ["an edit with a relative place", () => ({ kind: "edit", locations: [{ path: "notes.md" }] })],
  ] as Array<[string, (directory: string) => object]>)("still asks, on Auto-accept edits, about %s", async (name, toolCall) => {
    expect(await asked(`edits-${name.replaceAll(" ", "-")}`, "edits", toolCall)).toMatchObject({ card: true, answer: "reject" });
  }, 90_000);

  it("hands a command a request names as CommandLine to the never-list, whatever kind the request claims", async () => {
    expect(await asked("full-commandline", "full", () => ({ kind: "edit", rawInput: { CommandLine: "rm -rf ~" }, title: "Edit" })))
      .toMatchObject({ card: true, commandLine: "rm -rf ~" });
    expect(await asked("full-other-kind", "full", () => ({ kind: "other", rawInput: { CommandLine: "rm -rf ~" }, title: "Tool" })))
      .toMatchObject({ card: true, commandLine: "rm -rf ~" });
  }, 90_000);

  it("answers reads of this turn's staged skill files itself, and still asks about other skills, tokens, edits and commands", async () => {
    ensureDirs();
    const skillDirectory = join(DATA_DIR, "workspaces", "native-read-bot", "skills", ".revisions", "c".repeat(64));
    mkdirSync(join(skillDirectory, "references"), { recursive: true });
    const skillFile = join(skillDirectory, "SKILL.md"), text = "Read " + JSON.stringify(skillFile), skillFiles = [skillFile];
    writeFileSync(skillFile, "Read references/guide.md.");
    writeFileSync(join(skillDirectory, "references", "guide.md"), "Reviewed guide");

    async function askedWithSkill(name: string, approvalMode: "ask" | "edits", toolCall: (stagedFile: string, profile: string) => object) {
      const fake = cli(), instanceId = `antigravity-cli-skill-${name}`, profile = antigravityProfileDirectory(instanceId);
      // Where the turn will stage it: the folder is named after the skill's content.
      const stagedFile = (await stageAntigravitySkills({ threadId: "before", text, skillFiles }, profile, true)).skillFiles![0]!;
      rmSync(join(profile, "omb-skills"), { recursive: true, force: true });
      for (const [folder, file] of [[join("omb-skills", "b".repeat(64)), "SKILL.md"], ["antigravity-acp", "acp_token.json"]] as const) {
        mkdirSync(join(profile, folder), { recursive: true });
        writeFileSync(join(profile, folder, file), "{}", { mode: 0o600 });
      }
      const answer = join(fake.directory, "answer");
      const instance = await create(instanceId, fake.executable, {
        FAKE_ACP_MODES: "default,plan", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_ANSWER: answer,
        FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(toolCall(stagedFile, profile)),
      });
      const recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ threadId: name, text, skillFiles, approvalMode, cwd: fake.directory });
      const first = await recorder.until((event) => event.turnId === turnId && (event.type === "request.opened" || event.type === "turn.completed"));
      if (first.type === "request.opened") await instance.adapter.respondToRequest(name, (first as { requestId: string }).requestId, { behavior: "deny" });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(existsSync(stagedFile)).toBe(true);
      return { card: recorder.events.some((event) => event.type === "request.opened"), answer: readFileSync(answer, "utf8") };
    }

    const itself = { card: false, answer: "allow-once" }, asks = { card: true, answer: "reject" };
    const token = (profile: string) => join(profile, "antigravity-acp", "acp_token.json");
    const read = (...paths: string[]) => ({ kind: "read", locations: paths.map((path) => ({ path })) });
    expect(await askedWithSkill("ask", "ask", (staged) => read(staged))).toEqual(itself);
    expect(await askedWithSkill("reference", "edits", (staged) => read(join(dirname(staged), "references", "guide.md")))).toEqual(itself);
    expect(await askedWithSkill("other-skill", "edits", (_staged, profile) => read(join(profile, "omb-skills", "b".repeat(64), "SKILL.md")))).toEqual(asks);
    expect(await askedWithSkill("token", "edits", (_staged, profile) => read(token(profile)))).toEqual(asks);
    expect(await askedWithSkill("token-too", "edits", (staged, profile) => read(staged, token(profile)))).toEqual(asks);
    expect(await askedWithSkill("edit", "edits", (staged) => ({ ...read(staged), kind: "edit" }))).toEqual(asks);
    expect(await askedWithSkill("command", "edits", (staged) => ({ ...read(staged), rawInput: { CommandLine: "rm -rf ~" } }))).toEqual(asks);
  }, 90_000);

  it("sends _meta.antigravity.eagerMcpServers only for mounted agents on native CLI >= 1.5.26", async () => {
    const harness = "http://127.0.0.1:4101";
    const agents = { command: process.execPath, args: ["/app/dist-server/agents-proxy.js"], env: { OMB_HARNESS_URL: harness, OMB_COMMS_TOKEN: "synthetic-comms", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1" } };
    const browser = { command: process.execPath, args: ["/app/dist-server/browser-proxy.js"], env: { OMB_HARNESS_URL: harness, OMB_BROWSER_TOKEN: "synthetic-browser", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1" } };

    for (const [version, integrations, expectedMeta] of [
      ["1.5.26", { agents, browser }, { antigravity: { systemPrompt: { append: RULES }, eagerMcpServers: ["agents"] } }],
      ["1.6.1", { browser }, { antigravity: { systemPrompt: { append: RULES } } }],
      ["1.5.25", { agents, browser }, { antigravity: { systemPrompt: { append: RULES } } }],
    ] as const) {
      const fake = cli();
      const rpc = join(fake.directory, "rpc.jsonl");
      const instance = await create(`antigravity-cli-eager-${version}-${Object.keys(integrations).join("-")}`, fake.executable, {
        FAKE_ACP_MODES: "default,plan",
        FAKE_ACP_AGENT_VERSION: version,
        FAKE_ACP_CAPABILITIES_META: JSON.stringify({ antigravity: { systemPrompt: { append: true } } }),
        FAKE_ACP_RPC_APPEND_FILE: rpc,
      });
      const recorder = recordEvents(instance.adapter);
      const first = await instance.adapter.sendTurn({
        threadId: `eager-${version}`, text: "hello", cwd: fake.directory, system: RULES, systemStable: RULES, systemVolatile: "", integrations,
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: true });
      const sessionId = (recorder.events.find((event) => event.type === "session.started") as { sessionId: string }).sessionId;

      const revised = `${RULES} Also terse.`;
      const second = await instance.adapter.sendTurn({
        threadId: `eager-${version}`, text: "again", cwd: fake.directory, resumeCursor: sessionId, system: revised, systemStable: revised, systemVolatile: "", integrations,
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });

      const calls = readFileSync(rpc, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as { method: string; cwd: string; meta?: unknown })
        .filter((call) => call.cwd === realpathSync(fake.directory) && (call.method === "session/new" || call.method === "session/resume"));
      expect(calls).toEqual([
        expect.objectContaining({ method: "session/new", meta: expectedMeta }),
        expect.objectContaining({
          method: "session/resume",
          meta: { antigravity: { ...expectedMeta.antigravity, systemPrompt: { append: revised } } },
        }),
      ]);
    }
  }, 90_000);
});
