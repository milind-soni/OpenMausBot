import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const writes = vi.hoisted(() => ({ refused: false }));
vi.mock("./wrapper.ts", async (original) => {
  const actual = await original<typeof import("./wrapper.ts")>();
  const writeLauncher: typeof actual.writeLauncher = (...args) => {
    if (writes.refused) throw new Error("no space left on device");
    actual.writeLauncher(...args);
  };
  return { ...actual, writeLauncher };
});

import { removeTempDir } from "../../testing/cleanup.ts";
import type { ChromeIdentity } from "./identity.ts";
import { chromeForTestingExecutable, chromeForTestingPin, type installChromeForTesting } from "./install.ts";
import { BrowserHostError, hostSetupOf } from "./host-setup.ts";
import { ChromeLaunchError } from "./launch.ts";
import { ChromeLauncher, runsLauncher } from "./launcher.ts";
import { chromeHost } from "./resolve.ts";
import type { IdentitySidecars } from "./sidecar.ts";
import { launcherPath, windowsLauncherPath } from "./wrapper.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

const identity = (major: string, brand = "Google Chrome"): ChromeIdentity => ({
  userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
  userAgentMetadata: {
    brands: [{ brand, version: major }, { brand: "Chromium", version: major }], fullVersionList: [{ brand, version: `${major}.0.1.2` }, { brand: "Chromium", version: `${major}.0.1.2` }],
    fullVersion: `${major}.0.1.2`, platform: "macOS", platformVersion: "26.3.1", architecture: "arm", model: "", mobile: false, bitness: "64", wow64: false, formFactors: ["Desktop"],
  },
});

/** A Mac whose LaunchServices knows a Google Chrome in a temporary folder, or none. */
function mac(options: { chrome?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omb-launcher-"));
  folders.push(root);
  const app = join(root, "Google Chrome.app");
  const chrome = posix.join(app, "Contents/MacOS/Google Chrome");
  if (options.chrome !== false) {
    mkdirSync(dirname(chrome), { recursive: true });
    writeFileSync(chrome, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(app, "Contents", "Info.plist"), "<plist>155.0.1.2</plist>");
  }
  const dataDir = join(root, "data");
  const env = { HOME: root, ...options.env };
  // Only this folder exists for the launcher: the machine running the test may have a Google Chrome of its own.
  const inside = (path: string) => path.startsWith(root) || path.startsWith(options.env?.OMB_CHROME_PATH ?? "\0");
  const real = chromeHost({ dataDir, env, platform: "darwin", arch: "arm64" });
  const host = { ...real, exists: (path: string) => inside(path) && existsSync(path), list: (folder: string) => inside(folder) ? real.list(folder) : [], appForBundleId: () => options.chrome === false ? null : app };
  return { root, app, chrome, dataDir, env, host };
}

function sidecars() {
  return { ensure: vi.fn(async () => {}), forget: vi.fn(), attached: () => false } as unknown as IdentitySidecars & { ensure: ReturnType<typeof vi.fn>; forget: ReturnType<typeof vi.fn> };
}

function launcher(machine: ReturnType<typeof mac>, overrides: Partial<ConstructorParameters<typeof ChromeLauncher>[0]> = {}) {
  return new ChromeLauncher({
    dataDir: machine.dataDir, env: machine.env, platform: "darwin", arch: "arm64", host: machine.host, engine: () => ({ managed: true }),
    calibrate: vi.fn(async () => identity("155")), screen: async () => ({ width: 1440, height: 900 }), sidecars: sidecars(), log: () => {},
    install: async () => { throw new Error("offline"); },
    // A Mac's launcher is a shell script, which a Windows machine running this test cannot start.
    ...(process.platform === "win32" ? { checkLauncher: async () => {} } : {}),
    ...overrides,
  });
}

const headless = (path: string) => ({ command: "/engine/agent-browser", env: { AGENT_BROWSER_EXECUTABLE_PATH: path, AGENT_BROWSER_HEADLESS: "1" } });

function windows() {
  const root = mkdtempSync(join(tmpdir(), "omb-launcher-win-"));
  folders.push(root);
  const exe = join(root, "chrome.exe");
  writeFileSync(exe, "MZ");
  const dataDir = join(root, "data");
  const env = { USERPROFILE: root };
  const real = chromeHost({ dataDir, env, platform: "win32", arch: "x64" });
  const host = { ...real, exists: (path: string) => path === exe, list: () => [], registryValue: () => exe, registryKeyExists: () => false };
  const built = vi.fn(async (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "MZ"); });
  const lines: string[] = [];
  const start = (overrides: Partial<ConstructorParameters<typeof ChromeLauncher>[0]> = {}) => new ChromeLauncher({
    dataDir, env, platform: "win32", arch: "x64", host, engine: () => ({ managed: true }), buildLauncher: built,
    calibrate: vi.fn(async () => identity("155")), screen: async () => ({ width: 1536, height: 864 }), sidecars: sidecars(), log: (line) => lines.push(line),
    install: async () => { throw new Error("offline"); },
    ...overrides,
  });
  return { exe, dataDir, built, lines, start, windowless: windowsLauncherPath(dataDir), batch: launcherPath(dataDir, "win32") };
}

describe("the Chrome launcher", () => {
  it("uses a separate Mac app for compatible local profiles without switching newer ones", async () => {
    const machine = mac();
    const install = vi.fn(async ({ dataDir, pin }: Parameters<typeof installChromeForTesting>[0]) => {
      const path = chromeForTestingExecutable(dataDir, pin);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
      return path;
    });
    const chrome = launcher(machine, { wrapper: false, install, calibrate: async (path) => identity(path === machine.chrome ? "155" : "153") });
    expect(await chrome.binary()).toMatchObject({ source: "downloaded", product: "Chrome/153.0.1.2" });
    expect(await chrome.binary("154.0")).toMatchObject({ path: machine.chrome, product: "Chrome/155.0.1.2" });
    expect((await chrome.binary("153.0.1.2")).source).toBe("downloaded");
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("uses installed Chrome when the separate download stalls", async () => {
    const machine = mac();
    const install = vi.fn(() => new Promise<string>(() => {}));
    const chrome = launcher(machine, { wrapper: false, install, readyWaitMs: 200, calibrate: async () => identity("155") });
    expect((await chrome.binary()).path).toBe(machine.chrome);
  });

  it("bounds and shares installed Chrome calibration for newer profiles", async () => {
    const machine = mac();
    const install = vi.fn(() => new Promise<string>(() => {}));
    const calibrate = vi.fn(() => new Promise<never>(() => {}));
    const chrome = launcher(machine, { wrapper: false, install, readyWaitMs: 50, calibrate });
    await Promise.all([1, 2].map(() => expect(chrome.binary("154.0")).rejects.toThrow("Getting the browser ready")));
    expect(calibrate).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalled();
  });

  it("leaves Intel and explicitly selected Mac browsers alone", async () => {
    const machine = mac();
    const install = vi.fn(async () => { throw new Error("unexpected download"); });
    const intel = launcher(machine, { wrapper: false, install, host: { ...machine.host, arch: "x64" } });
    expect((await intel.binary()).source).toBe("installed");
    const named = launcher(machine, { wrapper: false, install, host: { ...machine.host, env: { OMB_CHROME_PATH: machine.chrome } } });
    expect((await named.binary()).source).toBe("named");
    expect(install).not.toHaveBeenCalled();
  });

  it("keeps installed Chrome if the separate Mac app cannot be downloaded", async () => {
    const machine = mac();
    const install = vi.fn(async () => { throw new Error("offline"); });
    expect((await launcher(machine, { wrapper: false, install }).binary()).path).toBe(machine.chrome);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("gives agent-browser a launcher for the installed Google Chrome, with the identity read from that binary", async () => {
    const machine = mac();
    const calibrate = vi.fn(async () => identity("155"));
    const chrome = launcher(machine, { calibrate });
    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: chrome.path, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    await chrome.ready(headless(chrome.path));
    expect(calibrate).toHaveBeenCalledExactlyOnceWith(machine.chrome, { ...machine.env, HOME: userInfo().homedir });
    const script = readFileSync(chrome.path, "utf8");
    expect(script).toContain(`exec '${machine.chrome}' "$@"`);
    expect(script).toContain(`'--user-agent=${identity("155").userAgent}'`);
    expect(script).toContain("'--screen-info={1440x900}'");
    expect(script).toContain(`HOME='${userInfo().homedir}'`);
    expect(script).toContain("'--use-mock-keychain'");
    expect(chrome.describe()).toBe("Google Chrome 155 (installed)");
    await launcher(machine, { calibrate }).ready(headless(chrome.path));
    expect(calibrate).toHaveBeenCalledOnce();
  });

  it("refreshes the launcher language if the app language changes while its check is pending", async () => {
    const machine = mac({ env: { LANG: "en_US.UTF-8" } });
    let appLanguage = "en";
    let beginCheck!: () => void;
    let finishCheck!: () => void;
    const checking = new Promise<void>((resolve) => { beginCheck = resolve; });
    const check = new Promise<void>((resolve) => { finishCheck = resolve; });
    const chrome = launcher(machine, {
      language: () => appLanguage,
      checkLauncher: async () => { beginCheck(); await check; },
    });

    const ready = chrome.ready(headless(chrome.path));
    await checking;
    expect(readFileSync(chrome.path, "utf8")).toContain("'--lang=en'");
    appLanguage = "ko";
    finishCheck();
    await ready;

    expect(readFileSync(chrome.path, "utf8")).toContain("'--lang=ko-KR'");
  });

  it("refreshes the launcher language between env and a cached ready call", async () => {
    const machine = mac({ env: { LANG: "en_US.UTF-8" } });
    let appLanguage = "en";
    const chrome = launcher(machine, { language: () => appLanguage });
    await chrome.ready(headless(chrome.path));
    expect(readFileSync(chrome.path, "utf8")).toContain("'--lang=en'");

    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: chrome.path, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    appLanguage = "ko";
    await chrome.ready(headless(chrome.path));

    expect(readFileSync(chrome.path, "utf8")).toContain("'--lang=ko-KR'");
  });

  it("reads the identity again after Chrome updated itself in place", async () => {
    const machine = mac();
    const calibrate = vi.fn(async () => identity("155"));
    const chrome = launcher(machine, { calibrate });
    await chrome.ready(headless(chrome.path));
    calibrate.mockResolvedValue(identity("156"));
    writeFileSync(join(machine.app, "Contents", "Info.plist"), "<plist>156.0.1.2</plist>");
    utimesSync(join(machine.app, "Contents", "Info.plist"), new Date(), new Date(Date.now() + 60_000));
    await chrome.ready(headless(chrome.path));
    expect(calibrate).toHaveBeenCalledTimes(2);
    expect(readFileSync(chrome.path, "utf8")).toContain("Chrome/156.0.0.0");
    expect(chrome.describe()).toBe("Google Chrome 156 (installed)");
  });

  it("downloads Chrome for Testing where there is no Chrome, and says how far it got while a call waits", async () => {
    const machine = mac({ chrome: false });
    const pin = chromeForTestingPin("darwin", "arm64")!;
    let finish!: () => void;
    const install = vi.fn(async (options: Parameters<typeof installChromeForTesting>[0]) => {
      options.onProgress?.({ received: 52 * 1_048_576, total: pin.bytes });
      await new Promise<void>((resolve) => { finish = resolve; });
      const path = chromeForTestingExecutable(options.dataDir, options.pin);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
      return path;
    });
    const chrome = launcher(machine, { install, readyWaitMs: 20, calibrate: async () => identity("153", "Not_A Brand") });
    expect(chrome.describe()).toBe("Chrome for Testing 153.0.8010.47 (not downloaded yet)");
    await expect(chrome.ready(headless(chrome.path))).rejects.toThrow("Getting the browser ready (52 of 182 MB). Try again in a minute.");
    expect(chrome.describe()).toBe("Chrome for Testing 153.0.8010.47 (downloading: 52 of 182 MB)");
    finish();
    await chrome.prepare();
    await chrome.ready(headless(chrome.path));
    expect(install).toHaveBeenCalledOnce();
    expect(chrome.describe()).toBe("Chrome for Testing 153 (downloaded)");
  });

  it("on a Linux server keeps the download it started when agent-browser's PATH later shows a browser", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-launcher-"));
    folders.push(root);
    // A drive-free PATH: on Windows a "C:" in the temp folder would be split at ":".
    let enginePath = "/engine/bin";
    const env = { HOME: root };
    const real = chromeHost({ dataDir: join(root, "data"), env, platform: "linux", arch: "x64", enginePath: () => enginePath });
    const host = { ...real, exists: (path: string) => path === "/engine/extra/chromium" ? existsSync(join(root, "extra", "chromium")) : path.startsWith(root) && existsSync(path), list: (folder: string) => folder.startsWith(root) ? real.list(folder) : [] };
    let finish!: () => void;
    const install = vi.fn(async (options: Parameters<typeof installChromeForTesting>[0]) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      const path = chromeForTestingExecutable(options.dataDir, options.pin);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
      return path;
    });
    const chrome = new ChromeLauncher({
      dataDir: join(root, "data"), env, platform: "linux", arch: "x64", host, engine: () => ({ managed: true }), install,
      calibrate: async () => identity("153", "Not_A Brand"), screen: async () => ({ width: 1440, height: 900 }), sidecars: sidecars(), log: () => {}, checkLauncher: async () => {},
    });
    const launching = { AGENT_BROWSER_EXECUTABLE_PATH: chrome.path, AGENT_BROWSER_HIDE_SCROLLBARS: "0" };
    expect(chrome.env()).toEqual(launching);
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    // The login shell's PATH arrives while Chrome for Testing downloads, with a Chromium on it.
    mkdirSync(join(root, "extra"), { recursive: true });
    writeFileSync(join(root, "extra", "chromium"), "#!/bin/sh\n", { mode: 0o755 });
    enginePath = "/engine/extra";
    expect(chrome.env()).toEqual(launching);
    finish();
    await chrome.prepare();
    expect(chrome.env()).toEqual(launching);
    expect(install).toHaveBeenCalledOnce();
  });

  it("uses Chrome for Testing when the installed Google Chrome cannot start headless", async () => {
    const machine = mac();
    const install = vi.fn(async (options: Parameters<typeof installChromeForTesting>[0]) => {
      const path = chromeForTestingExecutable(options.dataDir, options.pin);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
      return path;
    });
    const calibrate = vi.fn(async (path: string) => {
      if (path === machine.chrome) throw new Error("the browser exited (1) before it answered");
      return identity("153", "Not_A Brand");
    });
    const chrome = launcher(machine, { install, calibrate });
    await chrome.ready(headless(chrome.path));
    expect(chrome.describe()).toBe("Chrome for Testing 153 (downloaded)");
    expect(readFileSync(chrome.path, "utf8")).toMatch(/chrome-mac-arm64[\\/]Google Chrome for Testing\.app/u);
  });

  it("keeps the engine's own browser, and says why, when Chrome cannot be prepared at all", async () => {
    const named = mkdtempSync(join(tmpdir(), "omb-named-"));
    folders.push(named);
    writeFileSync(join(named, "chrome"), "#!/bin/sh\n", { mode: 0o755 });
    const chrome = launcher(mac({ env: { OMB_CHROME_PATH: join(named, "chrome") } }), {
      calibrate: async () => { throw new Error("the browser's user agent is not Chrome's"); },
    });
    const spec = headless(chrome.path);
    await expect(chrome.ready(spec)).rejects.toThrow("Chrome could not be started (the browser's user agent is not Chrome's). Try again: your next browser call uses the built-in browser.");
    expect(chrome.env()).toEqual({});
    expect(chrome.describe()).toContain("Chrome could not be started");
    expect(existsSync(chrome.path)).toBe(false);
  });

  it("counts a failed Chrome download as the engine's own shell, but not when an installed Google Chrome is what the engine uses", async () => {
    const bare = launcher(mac({ chrome: false }));
    expect(bare.runsShellForWantOfChrome()).toBe(false);
    await bare.prepare();
    expect(bare.env()).toEqual({});
    expect(bare.runsShellForWantOfChrome()).toBe(true);
    const machine = mac();
    const managed = launcher({ ...machine, host: { ...machine.host, exists: (path: string) => path.endsWith("com.google.Chrome.plist") || machine.host.exists(path) } });
    await managed.prepare();
    expect(managed.env()).toEqual({});
    expect(managed.runsShellForWantOfChrome()).toBe(false);
  });

  it("counts a downloaded Chrome that then fails its checks as the engine's own shell", async () => {
    const install = vi.fn(async (options: Parameters<typeof installChromeForTesting>[0]) => {
      const path = chromeForTestingExecutable(options.dataDir, options.pin);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
      return path;
    });
    const cached = launcher(mac({ chrome: false }), { install, calibrate: async () => { throw new Error("the browser exited (1) before it answered"); } });
    await cached.prepare();
    expect(install).toHaveBeenCalledTimes(1);
    expect(cached.plan()).toMatchObject({ kind: "chrome", chrome: { source: "downloaded" } });
    expect(cached.env()).toEqual({});
    expect(cached.runsShellForWantOfChrome()).toBe(true);
  });

  it("keeps what the host needs behind the error a viewer gets, when Chrome cannot start there", async () => {
    const named = mkdtempSync(join(tmpdir(), "omb-named-"));
    folders.push(named);
    writeFileSync(join(named, "chrome"), "#!/bin/sh\n", { mode: 0o755 });
    const host = new BrowserHostError("container");
    const chrome = launcher(mac({ env: { OMB_CHROME_PATH: join(named, "chrome") } }), {
      calibrate: async () => { throw new ChromeLaunchError(host.message, "Running as root without --no-sandbox is not supported.", host); },
    });
    const failure = await chrome.binary().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("OMB_BROWSER_SANDBOX=0");
    expect(hostSetupOf(failure)).toBe(host);
  });

  it("keeps a working launcher when reading a newer binary fails, rather than switch browsers mid-session", async () => {
    const machine = mac();
    const calibrate = vi.fn(async () => identity("155"));
    const chrome = launcher(machine, { calibrate });
    await chrome.ready(headless(chrome.path));
    calibrate.mockRejectedValue(new Error("Chrome crashed"));
    utimesSync(join(machine.app, "Contents", "Info.plist"), new Date(), new Date(Date.now() + 120_000));
    await chrome.ready(headless(chrome.path));
    expect(chrome.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: chrome.path });
    expect(chrome.describe()).toBe("Google Chrome 155 (installed)");
    await chrome.ready(headless(chrome.path));
    expect(calibrate).toHaveBeenCalledTimes(2);
  });

  it("moves the next browser to the time zone the owner's app gives the server later, as the server's own clock moves", async () => {
    const machine = mac({ env: { TZ: "UTC" } });
    const chrome = launcher(machine);
    await chrome.ready(headless(chrome.path));
    expect(readFileSync(chrome.path, "utf8")).toContain("TZ='UTC'");
    (machine.env as NodeJS.ProcessEnv).TZ = "Asia/Jerusalem";
    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: chrome.path, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    const script = readFileSync(chrome.path, "utf8");
    expect(script).toContain("TZ='Asia/Jerusalem'");
    expect(script).toContain(`'--user-agent=${identity("155").userAgent}'`);
  });

  it("starts the launcher once before any bot needs it, with the person's own home on a Mac whatever HOME the server has", async () => {
    const machine = mac();
    const checkLauncher = vi.fn(async () => {});
    const chrome = launcher(machine, { checkLauncher });
    await chrome.ready(headless(chrome.path));
    expect(checkLauncher).toHaveBeenCalledExactlyOnceWith(chrome.path, { ...machine.env, HOME: userInfo().homedir });
    expect(machine.env.HOME).not.toBe(userInfo().homedir);
  });

  it.skipIf(process.platform === "win32")("keeps the engine's own browser where the data dir cannot run the launcher", async () => {
    const machine = mac();
    const chrome = launcher(machine);
    chmodSync(machine.chrome, 0o644);
    await expect(chrome.ready(headless(chrome.path))).rejects.toThrow(/Chrome could not be started \(the browser launcher does not run here/);
    expect(chrome.env()).toEqual({});
    chmodSync(machine.chrome, 0o755);
  });

  it.skipIf(process.platform === "win32")("counts a launcher check that only ran out of time as running, and still refuses one that fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-launcher-check-"));
    folders.push(root);
    const slow = join(root, "slow.sh"), failing = join(root, "failing.sh");
    // A Cloud machine just after a restart: the launcher starts but answers late.
    writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
    writeFileSync(failing, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    await expect(runsLauncher(slow, process.env, 200)).resolves.toBeUndefined();
    await expect(runsLauncher(failing, process.env, 5_000)).rejects.toThrow(/the browser launcher does not run here/);
    chmodSync(slow, 0o644);
    await expect(runsLauncher(slow, process.env, 5_000)).rejects.toThrow(/the browser launcher does not run here/);
  });

  it.skipIf(process.platform === "win32")("downloads no second Chrome on the server image: both drivers run the Chrome the image names", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-launcher-"));
    folders.push(root);
    const imageChrome = join(root, "opt", "openmausbot-browser", "chrome");
    mkdirSync(dirname(imageChrome), { recursive: true });
    writeFileSync(imageChrome, "#!/bin/sh\n", { mode: 0o755 });
    const dataDir = join(root, "data");
    // The image's ENV (Dockerfile runtime stage), on linux/x64, where Chrome for Testing has a pin to download.
    const env = { HOME: root, AGENT_BROWSER_EXECUTABLE_PATH: imageChrome };
    expect(chromeForTestingPin("linux", "x64")).not.toBeNull();
    const real = chromeHost({ dataDir, env, platform: "linux", arch: "x64", enginePath: () => "/usr/local/bin:/usr/bin:/bin" });
    const host = { ...real, exists: (path: string) => path.startsWith(root) && existsSync(path), list: (folder: string) => folder.startsWith(root) ? real.list(folder) : [] };
    const install = vi.fn(async () => { throw new Error("no download on the image"); });
    const common = { dataDir, env, platform: "linux" as const, arch: "x64", host, install, calibrate: async () => identity("158", "Not_A Brand"), screen: async () => ({ width: 1440, height: 900 }), sidecars: sidecars(), log: () => {}, checkLauncher: async () => {} };
    // agent-browser's launcher, and OpenMausBot's own driver (server/browser/engines.ts: no wrapper, a managed engine).
    const agentBrowser = new ChromeLauncher({ ...common, engine: () => ({ managed: true }) });
    const own = new ChromeLauncher({ ...common, engine: () => ({ managed: true }), wrapper: false });
    await agentBrowser.ready(headless(agentBrowser.env().AGENT_BROWSER_EXECUTABLE_PATH!));
    expect(await own.binary()).toMatchObject({ path: imageChrome, source: "named" });
    expect(agentBrowser.describe()).toMatch(/\(named by OMB_CHROME_PATH or AGENT_BROWSER_EXECUTABLE_PATH\)$/);
    expect(readFileSync(agentBrowser.path, "utf8")).toContain(imageChrome);
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, "tools", "chrome"))).toBe(false);
  });

  it("changes nothing on OMB_BROWSER_LEGACY_SHELL=1", async () => {
    const machine = mac({ env: { OMB_BROWSER_LEGACY_SHELL: "1", OMB_RESOURCES_PATH: "/Applications/OpenMausBot.app/Contents/Resources" } });
    const calibrate = vi.fn();
    const chrome = launcher(machine, { calibrate });
    expect(chrome.env()).toEqual({});
    await chrome.ready(headless("/bundle/chrome-headless-shell"));
    await chrome.prepare();
    expect(calibrate).not.toHaveBeenCalled();
    expect(chrome.describe()).toBe("the bundled Chromium headless shell (OMB_BROWSER_LEGACY_SHELL=1)");
    expect(readdirSync(machine.root)).not.toContain("data");
  });

  it("gives a started browser its identity, with the person's languages as a list, only when it is this launcher's headless Chrome", async () => {
    const machine = mac({ env: { LANG: "en_US.UTF-8" } });
    const attached = sidecars();
    const chrome = launcher(machine, { sidecars: attached });
    chrome.setLanguageProvider(() => "ko");
    await chrome.started("bot-1", headless(chrome.path));
    expect(attached.ensure).not.toHaveBeenCalled();
    await chrome.ready(headless(chrome.path));
    expect(readFileSync(chrome.path, "utf8")).toContain("'--lang=ko-KR'");
    await chrome.started("bot-1", headless(chrome.path));
    expect(attached.ensure).toHaveBeenCalledExactlyOnceWith("bot-1", headless(chrome.path), { ...identity("155"), acceptLanguage: "ko-KR,ko,en-US,en" });
    await chrome.started("bot-2", { command: "/engine/agent-browser", env: { AGENT_BROWSER_EXECUTABLE_PATH: chrome.path } });
    await chrome.started("bot-3", { command: "/engine/agent-browser", env: { ...headless(chrome.path).env, AGENT_BROWSER_AUTO_CONNECT: "1" } });
    await chrome.started("bot-4", headless("/bundle/chrome-headless-shell"));
    expect(attached.ensure).toHaveBeenCalledOnce();
    chrome.stopped("bot-1");
    expect(attached.forget).toHaveBeenCalledWith("bot-1");
  });

  it("builds the Windows launcher from source when unpackaged Electron supplies a resources path", async () => {
    const machine = windows();
    const chrome = machine.start({ env: { OMB_RESOURCES_PATH: join(machine.dataDir, "resources"), OMB_DESKTOP_PACKAGED: "0" } });
    await chrome.prepare();
    expect(machine.built).toHaveBeenCalledExactlyOnceWith(machine.windowless);
    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
  });

  it("runs the packaged Windows launcher in place and keeps settings in the data folder", async () => {
    const machine = windows();
    const resources = join(dirname(machine.dataDir), "Program Files", "resources");
    const path = windowsLauncherPath(resources);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture");
    const checkLauncher = vi.fn(async () => {});
    const chrome = machine.start({ env: { OMB_RESOURCES_PATH: resources, OMB_DESKTOP_PACKAGED: "1" }, checkLauncher });
    const flags = join(machine.dataDir, "browser", "chrome-launcher.args");
    expect(chrome.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: path, OMB_CHROME_LAUNCHER_ARGS: flags });
    await chrome.ready(headless(path));
    expect(checkLauncher).toHaveBeenCalledOnce();
    expect(readFileSync(flags, "utf8").split("\r\n")[0]).toBe(machine.exe);
    expect(existsSync(machine.windowless)).toBe(false);
    expect(existsSync(join(dirname(path), "chrome-launcher.args"))).toBe(false);
    rmSync(flags);
    await chrome.ready(headless(path));
    expect(existsSync(flags)).toBe(true);
    rmSync(path);
    await expect(chrome.ready(headless(path))).rejects.toThrow("Getting the browser ready");
    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: machine.batch, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    expect(machine.built).not.toHaveBeenCalled();
  });

  it.each(["missing", "blocked"])("uses the batch fallback for a %s packaged launcher without compiling", async failure => {
    const machine = windows();
    const resources = join(dirname(machine.dataDir), "resources");
    const path = windowsLauncherPath(resources);
    if (failure === "blocked") {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "fixture");
    }
    const chrome = machine.start({ env: { OMB_RESOURCES_PATH: resources, OMB_DESKTOP_PACKAGED: "1" }, checkLauncher: async () => { throw new Error("blocked"); } });
    await chrome.prepare();
    expect(machine.built).not.toHaveBeenCalled();
    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: machine.batch, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    expect(readFileSync(machine.batch, "utf8")).toContain(machine.exe);
  });

  it("starts Chrome on Windows through a launcher that has no console, built before a bot needs it, with the same flags", async () => {
    const machine = windows();
    const chrome = machine.start();
    chrome.start();
    await chrome.prepare();
    expect(machine.built).toHaveBeenCalledExactlyOnceWith(machine.windowless);
    expect(chrome.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    await chrome.ready(headless(chrome.path));
    expect(readFileSync(join(dirname(machine.windowless), "chrome-launcher.args"), "utf8").split("\r\n")).toEqual([
      machine.exe, "--disable-blink-features=AutomationControlled", `--user-agent=${identity("155").userAgent}`, "--screen-info={1536x864}", "",
    ]);
    expect(existsSync(machine.batch)).toBe(false);
    const next = machine.start();
    expect(next.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless });
  });

  it("keeps the Windows batch file where the launcher cannot be built, and builds the launcher for a bot that starts a browser before the server prepared one", async () => {
    const blocked = windows();
    const refused = blocked.start({ buildLauncher: async () => { throw new Error("blocked by policy"); } });
    await refused.prepare();
    expect(refused.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: blocked.batch, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    expect(readFileSync(blocked.batch, "utf8")).toContain(`"--user-agent=${identity("155").userAgent}"`);
    expect(blocked.lines).toContainEqual(expect.stringContaining("blocked by policy"));
    const early = windows();
    const chrome = early.start();
    expect(chrome.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: early.windowless });
    expect(existsSync(early.windowless)).toBe(false);
    await chrome.ready(headless(early.windowless));
    expect(existsSync(early.windowless)).toBe(true);
    expect(existsSync(early.batch)).toBe(false);
    const earlyAndBlocked = windows();
    const first = earlyAndBlocked.start({ buildLauncher: async () => { throw new Error("blocked by policy"); } });
    expect(first.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: earlyAndBlocked.windowless });
    await expect(first.ready(headless(earlyAndBlocked.windowless))).rejects.toThrow("Getting the browser ready. Try again in a moment.");
    expect(first.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: earlyAndBlocked.batch });
    await expect(first.ready(headless(earlyAndBlocked.windowless)), "a call still carrying the launcher that was given up").rejects.toThrow("Getting the browser ready. Try again in a moment.");
    await first.ready({ command: "/engine/agent-browser", env: { ...headless(earlyAndBlocked.windowless).env, AGENT_BROWSER_AUTO_CONNECT: "1" } });
    await first.ready(headless("C:\\bundle\\chrome-headless-shell.exe"));
    await first.ready(headless(earlyAndBlocked.batch));
    expect(readFileSync(earlyAndBlocked.batch, "utf8")).toContain(earlyAndBlocked.exe);
  });

  it("builds a Windows launcher that went missing again at the same path, and where it cannot, refuses that launch and gives the batch file from then on", async () => {
    const machine = windows();
    await machine.start().prepare();
    const rebuilt = machine.start();
    expect(rebuilt.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless });
    rmSync(machine.windowless);
    await rebuilt.ready(headless(machine.windowless));
    expect(existsSync(machine.windowless), "while the browser was being prepared").toBe(true);
    rmSync(machine.windowless);
    await rebuilt.ready(headless(machine.windowless));
    expect(existsSync(machine.windowless), "once the browser was ready").toBe(true);
    const flags = join(dirname(machine.windowless), "chrome-launcher.args");
    rmSync(flags);
    await rebuilt.ready(headless(machine.windowless));
    expect(readFileSync(flags, "utf8"), "the file its flags are read from").toContain(`--user-agent=${identity("155").userAgent}`);
    expect(rebuilt.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless });
    const blocked = machine.start({ buildLauncher: async () => { throw new Error("blocked by policy"); } });
    expect(blocked.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless });
    await blocked.ready(headless(machine.windowless));
    rmSync(machine.windowless);
    await expect(blocked.ready(headless(machine.windowless))).rejects.toThrow("Getting the browser ready. Try again in a moment.");
    expect(blocked.env()).toEqual({ AGENT_BROWSER_EXECUTABLE_PATH: machine.batch, AGENT_BROWSER_HIDE_SCROLLBARS: "0" });
    expect(readFileSync(machine.batch, "utf8")).toContain(`"--user-agent=${identity("155").userAgent}"`);
    await blocked.ready(headless(machine.batch));
  });

  it("starts no browser while the Windows batch file it fell back to cannot be written, and writes it on a later try", async () => {
    const machine = windows();
    await machine.start().prepare();
    const chrome = machine.start({ buildLauncher: async () => { throw new Error("blocked by policy"); } });
    expect(chrome.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: machine.windowless });
    await chrome.ready(headless(machine.windowless));
    rmSync(machine.windowless);
    writes.refused = true;
    try {
      await expect(chrome.ready(headless(machine.windowless))).rejects.toThrow("Getting the browser ready. Try again in a moment.");
      expect(chrome.env()).toMatchObject({ AGENT_BROWSER_EXECUTABLE_PATH: machine.batch });
      await expect(chrome.ready(headless(machine.batch))).rejects.toThrow("Getting the browser ready. Try again in a moment.");
      expect(existsSync(machine.batch)).toBe(false);
    } finally {
      writes.refused = false;
    }
    await chrome.ready(headless(machine.batch));
    expect(readFileSync(machine.batch, "utf8")).toContain(`"--user-agent=${identity("155").userAgent}"`);
  });

  it("falls back to Microsoft Edge on Windows when installed Google Chrome fails headless calibration", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-launcher-win-edge-"));
    folders.push(root);
    const chromeExe = join(root, "chrome.exe");
    const edgeExe = join(root, "msedge.exe");
    writeFileSync(chromeExe, "MZ");
    writeFileSync(edgeExe, "MZ");
    const dataDir = join(root, "data");
    const env = { USERPROFILE: root };
    const real = chromeHost({ dataDir, env, platform: "win32", arch: "x64" });
    const host = {
      ...real,
      exists: (path: string) => path === chromeExe || path === edgeExe,
      list: () => [],
      registryValue: (key: string) => key.endsWith("chrome.exe") ? chromeExe : key.endsWith("msedge.exe") ? edgeExe : null,
      registryKeyExists: () => false,
    };
    const built = vi.fn(async (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "MZ"); });
    const calibrate = vi.fn(async (executable: string) => {
      if (executable === chromeExe) throw new Error("chrome exited early");
      return identity("159", "Microsoft Edge");
    });
    const lines: string[] = [];
    const chrome = new ChromeLauncher({
      dataDir, env, platform: "win32", arch: "x64", host, engine: () => ({ managed: true }),
      buildLauncher: built, calibrate, screen: async () => ({ width: 1536, height: 864 }),
      sidecars: sidecars(), log: (line) => lines.push(line),
    });
    await chrome.ready(headless(chrome.path));
    expect(calibrate).toHaveBeenNthCalledWith(1, chromeExe, env);
    expect(calibrate).toHaveBeenNthCalledWith(2, edgeExe, env);
    expect(readFileSync(join(dirname(chrome.path), "chrome-launcher.args"), "utf8")).toContain(edgeExe);
    expect(chrome.describe()).toBe("Microsoft Edge 159 (installed)");
    expect(lines).toContainEqual(expect.stringContaining("trying Microsoft Edge"));
  });
});

describe("switching between Chrome and Brave", () => {
  function withBrave() {
    const machine = mac();
    const brave = posix.join(machine.root, "Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
    const installBrave = () => {
      mkdirSync(dirname(brave), { recursive: true });
      writeFileSync(brave, "#!/bin/sh\n", { mode: 0o755 });
    };
    return { machine, brave, installBrave };
  }

  it("starts the browser chosen last, also while the other is still being prepared", async () => {
    const { machine, brave, installBrave } = withBrave();
    installBrave();
    let chromeRead!: (value: ChromeIdentity) => void;
    const calibrate = vi.fn((path: string) => path === brave ? Promise.resolve(identity("159", "Brave")) : new Promise<ChromeIdentity>((resolve) => { chromeRead = resolve; }));
    const chrome = launcher(machine, { calibrate });
    const first = chrome.prepare();
    chrome.useBrowser("brave");
    chromeRead(identity("155"));
    await first;
    await chrome.prepare();
    expect(chrome.describe()).toBe("Brave 159 (chosen in Settings or by OMB_BOT_BROWSER)");
    expect(readFileSync(chrome.path, "utf8")).toContain(brave);
    chrome.useBrowser("auto");
    const back = chrome.prepare();
    chromeRead(identity("155"));
    await back;
    expect(chrome.describe()).toBe("Google Chrome 155 (installed)");
  });

  it("moves to a Brave installed or removed since only when asked to look again", async () => {
    const { machine, brave, installBrave } = withBrave();
    const chrome = launcher(machine, { calibrate: async (path) => path === brave ? identity("159", "Brave") : identity("155") });
    chrome.useBrowser("brave");
    expect([chrome.braveInstalled(), chrome.startsBrave(), chrome.braveMoved()]).toEqual([false, false, false]);
    installBrave();
    expect([chrome.startsBrave(), chrome.braveMoved()]).toEqual([false, true]);
    expect((await chrome.binary()).path, "a session keeps the browser its profile is for").toBe(machine.chrome);
    chrome.useBrowser("brave");
    expect([chrome.startsBrave(), chrome.braveMoved()]).toEqual([true, false]);
    expect((await chrome.binary()).path).toBe(brave);
    rmSync(brave);
    expect([chrome.startsBrave(), chrome.braveMoved()]).toEqual([true, true]);
    chrome.useBrowser("brave");
    expect((await chrome.binary()).path).toBe(machine.chrome);
  });

  it("names Brave when it is Brave that could not start", async () => {
    const { machine, installBrave } = withBrave();
    installBrave();
    const chrome = launcher(machine, { calibrate: async () => { throw new Error("no Brave today"); } });
    chrome.useBrowser("brave");
    await expect(chrome.ready({ command: "agent-browser", env: chrome.env() })).rejects.toThrow("Brave could not be started (no Brave today)");
  });

  it("gives up Brave's profile with a Brave that cannot start, and tries again once it was replaced", async () => {
    const { machine, brave, installBrave } = withBrave();
    installBrave();
    let works = false;
    const calibrate = vi.fn(async () => { if (!works) throw new Error("no Brave today"); return identity("159", "Brave"); });
    const chrome = launcher(machine, { calibrate });
    chrome.useBrowser("brave");
    await expect(chrome.binary()).rejects.toThrow("no Brave today");
    expect([chrome.startsBrave(), chrome.braveMoved(), chrome.env()]).toEqual([false, false, {}]);
    chrome.useBrowser("brave");
    await expect(chrome.binary()).rejects.toThrow("no Brave today");
    expect(calibrate, "one failure is not tried again").toHaveBeenCalledOnce();
    works = true;
    writeFileSync(brave, "#!/bin/sh\n# a newer one\n", { mode: 0o755 });
    expect(chrome.braveMoved()).toBe(true);
    chrome.useBrowser("brave");
    expect((await chrome.binary()).path).toBe(brave);
  });

  it("refuses agent-browser a profile that is not the prepared browser's", async () => {
    const { machine, installBrave } = withBrave();
    installBrave();
    const chrome = launcher(machine, { calibrate: async () => identity("159", "Brave") });
    chrome.useBrowser("brave");
    const spec = (profile: string) => ({ command: "agent-browser", env: { ...chrome.env(), AGENT_BROWSER_PROFILE: profile } });
    await chrome.ready(spec("/profiles/a-brave"));
    await expect(chrome.ready(spec("/profiles/a"))).rejects.toThrow("Try again in a moment");
  });

  it("refuses a call for Chrome's profile that waited while a switch to Brave is still being prepared", async () => {
    const { machine, brave, installBrave } = withBrave();
    installBrave();
    let chromeRead!: (value: ChromeIdentity) => void;
    const chrome = launcher(machine, { calibrate: (path) => new Promise((resolve) => { if (path !== brave) chromeRead = resolve; }) });
    const waiting = chrome.ready({ command: "agent-browser", env: { ...chrome.env(), AGENT_BROWSER_PROFILE: "/profiles/a" } });
    await vi.waitFor(() => expect(chromeRead).toBeDefined());
    chrome.useBrowser("brave");
    chromeRead(identity("155"));
    await expect(waiting).rejects.toThrow("Try again in a moment");
  });

  it("tries again a Brave replaced while the one before it was failing", async () => {
    const { machine, brave, installBrave } = withBrave();
    installBrave();
    const chrome = launcher(machine, { calibrate: async () => {
      writeFileSync(brave, "#!/bin/sh\n# a newer one\n", { mode: 0o755 });
      throw new Error("no Brave today");
    } });
    chrome.useBrowser("brave");
    await expect(chrome.binary()).rejects.toThrow("no Brave today");
    expect(chrome.braveMoved()).toBe(true);
  });

  it("leaves the browser to an operator who named one", () => {
    const { machine, installBrave } = withBrave();
    installBrave();
    const chrome = launcher(machine, { env: { OMB_CHROME_PATH: machine.chrome } });
    chrome.useBrowser("brave");
    expect([chrome.braveInstalled(), chrome.startsBrave()]).toEqual([null, false]);
  });
});
