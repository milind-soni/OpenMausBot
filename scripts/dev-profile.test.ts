import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { instanceConfigs } from "../server/config.ts";
import { assertIsolated, DevProfileError, devConfig, devEnvironment, displayVariables, installedAppFolders, RESERVED_PORTS, resolveDevProfile } from "./dev-profile.ts";

const home = join(homedir(), "fake-home");
const installed = installedAppFolders(home, join(home, "AppData", "Roaming"));
const profileIn = (dir: string, env: NodeJS.ProcessEnv = {}) => resolveDevProfile({ OMB_DEV_PROFILE_DIR: dir, ...env });

describe("the development profile", () => {
  it("refuses a profile inside the installed folder even when its name starts with two dots", () => {
    const nested = join(installed[0]!, "..dev");
    expect(() => assertIsolated(profileIn(nested), installed)).toThrow(DevProfileError);
  });

  it("gives the desktop on Linux the display and the cookie that opens it, and nothing on other systems", () => {
    expect(displayVariables({ DISPLAY: ":0", HOME: "/home/dev", PATH: "/bin" }, "linux")).toEqual({ DISPLAY: ":0", XAUTHORITY: join("/home/dev", ".Xauthority") });
    expect(displayVariables({ DISPLAY: ":0", XAUTHORITY: "/run/cookie" }, "linux")).toEqual({ DISPLAY: ":0", XAUTHORITY: "/run/cookie" });
    expect(displayVariables({ DISPLAY: ":0" }, "win32")).toEqual({});
  });

  it("lives in the checkout and keeps clear of the installed app", () => {
    const profile = resolveDevProfile({}, join(home, "..", "checkout"));
    expect(profile.dir).toBe(join(home, "..", "checkout", ".omb-dev"));
    expect(() => assertIsolated(profile, installed)).not.toThrow();
  });

  it("refuses a folder that is, holds or sits inside one the installed app owns", () => {
    for (const dir of [join(home, ".openmausbot"), join(home, ".openmausbot", "dev"), home, join(home, "AppData", "Roaming", "openmausbot")]) {
      expect(() => assertIsolated(profileIn(dir), installed), dir).toThrow(DevProfileError);
    }
  });

  it("refuses the native profile folders of Linux and macOS", () => {
    const native = installedAppFolders(home, join(home, "AppData", "Roaming"), join(home, ".config"));
    for (const dir of [join(home, ".config", "OpenMausBot"), join(home, "Library", "Application Support", "openmausbot")]) {
      expect(() => assertIsolated(profileIn(dir), native), dir).toThrow(DevProfileError);
    }
  });

  it("refuses a folder that reaches an installed one through a symlink", () => {
    const base = mkdtempSync(join(tmpdir(), "omb-dev-alias-"));
    try {
      const real = join(base, "installed");
      mkdirSync(real);
      symlinkSync(real, join(base, "alias"), "junction");
      expect(() => assertIsolated(profileIn(join(base, "alias", "dev")), [real])).toThrow(DevProfileError);
      expect(() => assertIsolated(profileIn(join(base, "elsewhere")), [real])).not.toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses every port the installed app uses, and a clash between its own", () => {
    for (const port of RESERVED_PORTS.filter((value) => value >= 1024 && value < 65_000)) {
      expect(() => assertIsolated(profileIn(join(home, "dev"), { OMB_DEV_PORT: String(port) }), installed), String(port)).toThrow(DevProfileError);
      expect(() => assertIsolated(profileIn(join(home, "dev"), { OMB_DEV_UI_PORT: String(port) }), installed), String(port)).toThrow(DevProfileError);
    }
    for (const env of [{ OMB_DEV_PORT: "19001" }, { OMB_DEV_PORT: "18999" }, { OMB_DEV_UI_PORT: "5300" }, { OMB_DEV_UI_PORT: "8799" }]) expect(() => resolveDevProfile(env), JSON.stringify(env)).toThrow(/range/);
    expect(resolveDevProfile({ OMB_DEV_PORT: "18890", OMB_DEV_UI_PORT: "5290" })).toMatchObject({ serverPort: 18890, webhookPort: 18891, uiPort: 5290 });
  });

  it("refuses a port that is not one", () => {
    expect(() => resolveDevProfile({ OMB_DEV_PORT: "80" })).toThrow(DevProfileError);
    expect(() => resolveDevProfile({ OMB_DEV_UI_PORT: "x" })).toThrow(DevProfileError);
  });
});

describe("what the development profile runs with", () => {
  const profile = profileIn(join(home, "dev"));
  const env = devEnvironment(profile, { OPENAI_API_KEY: "sk-real", ANTHROPIC_API_KEY: "sk-real", HOME: home });

  it("puts home, data and ports on the profile and leaves the machine's secrets out", () => {
    expect(env).toMatchObject({ OMB_DATA_DIR: profile.dataDir, HOME: profile.dataDir, USERPROFILE: profile.dataDir, OMB_PORT: "18899", OMB_WEBHOOK_PORT: "18900", OMB_UI_PORT: "5299", ELECTRON_START_URL: "http://127.0.0.1:5299" });
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("has the fake Claude as its only engine once the server has loaded the config", () => {
    const loaded = instanceConfigs(devConfig() as Parameters<typeof instanceConfigs>[0]);
    expect(Object.keys(loaded)).toEqual(["fake"]);
    expect((loaded.fake.config as { cli: string }).cli).toMatch(/fake-claude-cli\.ts$/);
  });
});
