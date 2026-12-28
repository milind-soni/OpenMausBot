import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import afterPack from "./after-pack.mjs";
import { LICENSE_FILES } from "./cua-linux-release.mjs";
import { verifyCloudflaredExecutable } from "./prepare-cloudflared.mjs";
import { pinnedClaudeSdkVersion, pinnedCursorSdkVersion, pinnedDuckdbVersion, pinnedOnePasswordVersion, pinnedResvgVersion } from "./prepare-duckdb.mjs";
import { duckdbInstall } from "./testing/duckdb-fixture.mjs";
import { verifyBrowserBundle } from "./prepare-browser.mjs";

vi.mock("./prepare-cloudflared.mjs", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, verifyCloudflaredExecutable: vi.fn(original.verifyCloudflaredExecutable) };
});
vi.mock("./prepare-browser.mjs", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, verifyBrowserBundle: vi.fn(original.verifyBrowserBundle) };
});

const temporaryDirectories = [];

describe("electron-builder.yml linux targets", () => {
  it("pins every linux target to the host arch, or CI's x64 job expands to arm64 without staged natives", () => {
    const config = parse(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
    for (const target of config.linux.target) {
      expect(target.arch).toBe("x64");
      expect(target.target).toBeTypeOf("string");
    }
    for (const resource of config.linux.extraResources) {
      if (resource.from.startsWith("dist-native/")) {
        expect(resource.from).toContain("${arch}");
      }
    }
  });
});

function fixture() {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-after-pack-"));
  temporaryDirectories.push(appOutDir);
  const resources = path.join(appOutDir, "resources");
  const cua = path.join(resources, "cua-linux-x64");
  const licenses = path.join(cua, "licenses");
  fs.mkdirSync(licenses, { recursive: true, mode: 0o775 });
  for (const directory of [appOutDir, resources, cua, licenses]) fs.chmodSync(directory, 0o775);
  for (const name of ["cua-driver", "cua-cursor-theme", "release.json"]) {
    fs.writeFileSync(path.join(cua, name), "fixture", { mode: 0o664 });
    fs.chmodSync(path.join(cua, name), 0o664);
  }
  for (const name of LICENSE_FILES) {
    fs.writeFileSync(path.join(licenses, name), "fixture", { mode: 0o664 });
    fs.chmodSync(path.join(licenses, name), 0o664);
  }
  return { appOutDir, resources, cua, licenses };
}

afterEach(() => {
  vi.resetAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("Linux afterPack permissions", () => {
  it("repairs every packaged CUA ancestor and resource mode", async () => {
    const { appOutDir, resources, cua, licenses } = fixture();

    await afterPack({ electronPlatformName: "linux", appOutDir });

    for (const directory of [appOutDir, resources, cua, licenses]) {
      expect(fs.lstatSync(directory).mode & 0o777).toBe(0o755);
    }
    for (const name of ["cua-driver", "cua-cursor-theme"]) {
      expect(fs.lstatSync(path.join(cua, name)).mode & 0o777).toBe(0o755);
    }
    expect(fs.lstatSync(path.join(cua, "release.json")).mode & 0o777).toBe(0o644);
    for (const name of fs.readdirSync(licenses)) {
      expect(fs.lstatSync(path.join(licenses, name)).mode & 0o777).toBe(0o644);
    }
  });

  it("fails closed when the runtime root is replaced by a symlink", async () => {
    const { appOutDir, cua } = fixture();
    const replacement = path.join(appOutDir, "replacement");
    fs.mkdirSync(replacement);
    fs.rmSync(cua, { recursive: true });
    fs.symlinkSync(replacement, cua, "dir");
    await expect(afterPack({ electronPlatformName: "linux", appOutDir })).rejects.toThrow(
      "must be a real directory",
    );
  });

  it("fails closed when the release manifest is missing", async () => {
    const { appOutDir, cua } = fixture();
    fs.unlinkSync(path.join(cua, "release.json"));
    await expect(afterPack({ electronPlatformName: "linux", appOutDir })).rejects.toThrow();
  });

  it("leaves non-Linux package modes unchanged", async () => {
    const { appOutDir, cua } = fixture();
    await afterPack({ electronPlatformName: "darwin", appOutDir });
    expect(fs.lstatSync(cua).mode & 0o777).toBe(0o775);
    expect(fs.lstatSync(path.join(cua, "cua-driver")).mode & 0o777).toBe(0o664);
  });
});

describe("desktop browser package gate", () => {
  it("builds the Windows launcher in resources and fails packaging if it cannot be built", async () => {
    const { appOutDir, resources } = fixture();
    const wrapper = await import("../server/browser/chrome/wrapper.ts");
    const build = vi.spyOn(wrapper, "buildWindowsLauncher").mockRejectedValue(new Error("compiler failed"));
    try {
      await expect(afterPack({ electronPlatformName: "win32", arch: 1, appOutDir })).rejects.toThrow("compiler failed");
      expect(build).toHaveBeenCalledExactlyOnceWith(wrapper.windowsLauncherPath(resources));
    } finally {
      build.mockRestore();
    }
  });

  it("rejects a missing browser manifest instead of accepting partial resources", async () => {
    const { appOutDir, resources } = fixture();
    fs.mkdirSync(path.join(resources, "browser-engine"));
    await expect(afterPack({ electronPlatformName: "win32", arch: 1, appOutDir }))
      .rejects.toThrow(/manifest\.json/);
  });

  it("rejects an unsupported package architecture before accepting the browser", async () => {
    const { appOutDir, resources } = fixture();
    fs.mkdirSync(path.join(resources, "browser-engine"));
    await expect(afterPack({ electronPlatformName: "win32", arch: 0, appOutDir }))
      .rejects.toThrow(/Unsupported desktop browser package architecture/);
  });
});

describe.skipIf(process.platform === "win32")("Linux arm64 package resources", () => {
  it("rejects missing and wrong-architecture cloudflared resources", async () => {
    const { appOutDir, resources, cua } = fixture();
    fs.rmSync(cua, { recursive: true });
    const context = { electronPlatformName: "linux", arch: 3, appOutDir, packager: { getResourcesDir: () => resources } };
    await expect(afterPack(context)).rejects.toThrow(/cloudflared/);

    const cloudflared = path.join(resources, "cloudflared");
    fs.mkdirSync(cloudflared);
    const executable = path.join(cloudflared, "cloudflared");
    const binary = Buffer.alloc(128);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(binary);
    binary.writeUInt16LE(62, 18);
    fs.writeFileSync(executable, binary);
    fs.mkdirSync(path.join(resources, "licenses"));
    fs.copyFileSync(new URL("../LICENSE", import.meta.url), path.join(resources, "licenses", "cloudflared-LICENSE.txt"));
    fs.copyFileSync(new URL("../third_party/cloudflared/README.md", import.meta.url), path.join(resources, "licenses", "cloudflared-README.md"));
    await expect(afterPack(context)).rejects.toThrow(/wrong cloudflared target/);
  });

  it("requires every supported resource but not the unavailable CUA driver", async () => {
    const { appOutDir, resources, cua } = fixture();
    fs.rmSync(cua, { recursive: true });
    const context = { electronPlatformName: "linux", arch: 3, appOutDir, packager: { getResourcesDir: () => resources } };
    const cloudflared = path.join(resources, "cloudflared");
    fs.mkdirSync(cloudflared);
    const executable = path.join(cloudflared, "cloudflared");
    fs.mkdirSync(path.join(resources, "licenses"));
    fs.copyFileSync(new URL("../LICENSE", import.meta.url), path.join(resources, "licenses", "cloudflared-LICENSE.txt"));
    fs.copyFileSync(new URL("../third_party/cloudflared/README.md", import.meta.url), path.join(resources, "licenses", "cloudflared-README.md"));
    const binary = Buffer.alloc(128);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(binary);
    binary.writeUInt16LE(183, 18);
    fs.writeFileSync(executable, binary);
    vi.mocked(verifyCloudflaredExecutable).mockImplementation(() => {});
    await expect(afterPack(context)).rejects.toThrow(/browser-engine/);

    const browser = path.join(resources, "browser-engine");
    fs.mkdirSync(browser);
    vi.mocked(verifyBrowserBundle).mockImplementation(() => {});
    await expect(afterPack(context)).rejects.toThrow(/duckdb/);
    expect(verifyCloudflaredExecutable).toHaveBeenCalledWith(executable, "linux-arm64");
    expect(verifyBrowserBundle).toHaveBeenCalledWith(browser, "linux-arm64");

    const duckdbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omb-arm64-duckdb-"));
    temporaryDirectories.push(duckdbRoot);
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const nodeModules = duckdbInstall(duckdbRoot, { version: pinnedDuckdbVersion(repoRoot), platform: "linux", arch: "arm64", resvgVersion: pinnedResvgVersion(repoRoot), onePasswordVersion: pinnedOnePasswordVersion(repoRoot), cursorSdkVersion: pinnedCursorSdkVersion(repoRoot), claudeSdkVersion: pinnedClaudeSdkVersion(repoRoot) });
    fs.cpSync(nodeModules, path.join(resources, "duckdb", "node_modules"), { recursive: true });
    await expect(afterPack(context)).resolves.toBeUndefined();
  });
});

// Real Mach-O fixtures: /usr/bin binaries are arm64e, not arm64, so compile.
const canBuildMachO = process.platform === "darwin" && fs.existsSync("/usr/bin/lipo") &&
  spawnSync("cc", ["--version"]).status === 0;

describe.skipIf(!canBuildMachO)("macOS afterPack platform-tools slices", () => {
  const binaries = {};
  let directory;
  const archs = (file) => execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim();

  beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "omb-macho-"));
    fs.writeFileSync(path.join(directory, "main.c"), "int main(void) { return 0; }\n");
    for (const arch of ["arm64", "x86_64"]) {
      binaries[arch] = path.join(directory, arch);
      execFileSync("cc", ["-arch", arch, "-o", binaries[arch], path.join(directory, "main.c")]);
    }
    binaries.fat = path.join(directory, "fat");
    execFileSync("/usr/bin/lipo", ["-create", binaries.arm64, binaries.x86_64, "-output", binaries.fat]);
  });
  afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

  function macApp() {
    const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-after-pack-mac-"));
    temporaryDirectories.push(appOutDir);
    const tools = path.join(appOutDir, "OpenMausBot.app", "Contents", "Resources", "android-platform-tools", "darwin");
    fs.mkdirSync(path.join(tools, "lib64"), { recursive: true });
    fs.copyFileSync(binaries.fat, path.join(tools, "adb"));
    fs.copyFileSync(binaries.fat, path.join(tools, "lib64", "libc++.dylib"));
    fs.chmodSync(path.join(tools, "adb"), 0o755);
    fs.writeFileSync(path.join(tools, "NOTICE.txt"), "notice");
    return { appOutDir, tools };
  }

  it.each([["arm64", 3], ["x86_64", 1]])("keeps only the %s slice of every Mach-O", async (expected, arch) => {
    const { appOutDir, tools } = macApp();
    await afterPack({ electronPlatformName: "darwin", arch, appOutDir });
    expect(archs(path.join(tools, "adb"))).toBe(expected);
    expect(archs(path.join(tools, "lib64", "libc++.dylib"))).toBe(expected);
    expect(fs.statSync(path.join(tools, "adb")).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(tools, "NOTICE.txt"), "utf8")).toBe("notice");
    expect(fs.readdirSync(tools).sort()).toEqual(["NOTICE.txt", "adb", "lib64"]);
  });

  it("never rewrites a hard-linked staging source", async () => {
    const { appOutDir, tools } = macApp();
    const staged = path.join(appOutDir, "staged-adb");
    fs.copyFileSync(binaries.fat, staged);
    fs.rmSync(path.join(tools, "adb"));
    fs.linkSync(staged, path.join(tools, "adb"));
    await afterPack({ electronPlatformName: "darwin", arch: 3, appOutDir });
    expect(archs(path.join(tools, "adb"))).toBe("arm64");
    expect(fs.readFileSync(staged).equals(fs.readFileSync(binaries.fat))).toBe(true);
  });

  it("fails packaging when a binary lacks the app's arch", async () => {
    const { appOutDir, tools } = macApp();
    fs.copyFileSync(binaries.x86_64, path.join(tools, "adb"));
    await expect(afterPack({ electronPlatformName: "darwin", arch: 3, appOutDir })).rejects.toThrow(/no arm64 slice/);
  });

  it("rejects a universal package instead of guessing a slice", async () => {
    const { appOutDir } = macApp();
    await expect(afterPack({ electronPlatformName: "darwin", arch: 4, appOutDir }))
      .rejects.toThrow(/Unsupported macOS package architecture/);
  });
});
