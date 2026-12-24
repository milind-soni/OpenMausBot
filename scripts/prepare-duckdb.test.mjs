import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cursorPlatformPackage, installedPackage, pinnedClaudeSdkVersion, pinnedCursorSdkVersion, pinnedDuckdbVersion, pinnedOnePasswordVersion, pinnedResvgVersion, platformPackage, resvgPlatformPackage, stageDuckdb, targetsFor, verifyDuckdbTree } from "./prepare-duckdb.mjs";

const PIN = "9.9.9-r.9";
const RESVG_PIN = "8.8.8";
const OP_PIN = "7.7.7";
const temporaryDirectories = [];

function temporary(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function writePackage(directory, name, version, files, scope = "@duckdb") {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: `${scope}/${name}`, version }));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(path.join(directory, file), content);
    else fs.writeFileSync(path.join(directory, file), content);
  }
}

/** A flat node_modules (npm's layout) holding the DuckDB, resvg and 1Password packages for one target. */
function flatInstall({ version = PIN, platform = "linux", arch = "x64", nativeFiles, resvgBinary = "node", onePasswordCore = OP_PIN } = {}) {
  const root = temporary("omb-duckdb-root-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@duckdb/node-api": PIN, "@resvg/resvg-js": RESVG_PIN, "@1password/sdk": OP_PIN } }));
  const nodeModules = path.join(root, "node_modules");
  const scope = path.join(nodeModules, "@duckdb");
  writePackage(path.join(scope, "node-api"), "node-api", version, { "lib/index.js": "module.exports = {};" });
  writePackage(path.join(scope, "node-bindings"), "node-bindings", version, { "duckdb.js": "module.exports = require('./x');" });
  const native = platformPackage(platform, arch);
  writePackage(path.join(scope, native), native, version, nativeFiles ?? { "duckdb.node": "node", [platform === "win32" ? "duckdb.dll" : platform === "darwin" ? "libduckdb.dylib" : "libduckdb.so"]: "lib" });
  const resvg = path.join(nodeModules, "@resvg");
  const resvgNative = resvgPlatformPackage(platform, arch);
  writePackage(path.join(resvg, "resvg-js"), "resvg-js", RESVG_PIN, { "index.js": "module.exports = require('./js-binding.js');" }, "@resvg");
  writePackage(path.join(resvg, resvgNative.name), resvgNative.name, RESVG_PIN, { [resvgNative.binary]: resvgBinary }, "@resvg");
  const onePassword = path.join(nodeModules, "@1password");
  writePackage(path.join(onePassword, "sdk"), "sdk", OP_PIN, { "dist/sdk.js": "module.exports = require('@1password/sdk-core');" }, "@1password");
  fs.writeFileSync(path.join(onePassword, "sdk", "package.json"), JSON.stringify({ name: "@1password/sdk", version: OP_PIN, dependencies: { "@1password/sdk-core": OP_PIN } }));
  writePackage(path.join(onePassword, "sdk-core"), "sdk-core", onePasswordCore, { "nodejs/core.js": "module.exports = {};", "nodejs/core_bg.wasm": Buffer.from([0, 97, 115, 109]) }, "@1password");
  return { root, nodeModules, scope, resvg, onePassword };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("the installer", () => {
  it("copies the node_modules directory itself: electron-builder drops a root-level node_modules from any tree it copies", () => {
    // A Windows checkout may carry CRLF; the capture must not end in \r.
    const yml = fs.readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const entries = [...yml.matchAll(/from: (dist-native\/duckdb\/[^\n]+)\n\s+to: ([^\n]+)/g)].map((m) => [m[1], m[2]]);
    expect(entries.length).toBeGreaterThanOrEqual(3);
    for (const [from, to] of entries) {
      expect(from, from).toMatch(/\/node_modules$/);
      expect(to).toBe("duckdb/node_modules");
    }
  });
});

describe("the pin", () => {
  it("requires an exact x.y.z version of @resvg/resvg-js", () => {
    const { root } = flatInstall();
    expect(pinnedResvgVersion(root)).toBe(RESVG_PIN);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@duckdb/node-api": PIN, "@resvg/resvg-js": "^8.8.8" } }));
    expect(() => pinnedResvgVersion(root)).toThrow(/exact x\.y\.z version/);
  });

  it("requires an exact x.y.z version of @1password/sdk", () => {
    const { root } = flatInstall();
    expect(pinnedOnePasswordVersion(root)).toBe(OP_PIN);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@1password/sdk": "^7.7.7" } }));
    expect(() => pinnedOnePasswordVersion(root)).toThrow(/exact x\.y\.z version/);
  });

  it("requires an exact x.y.z-r.n version of @duckdb/node-api", () => {
    const { root } = flatInstall();
    expect(pinnedDuckdbVersion(root)).toBe(PIN);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@duckdb/node-api": "^1.5.6-r.1" } }));
    expect(() => pinnedDuckdbVersion(root)).toThrow(/exact x\.y\.z-r\.n/);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: {} }));
    expect(() => pinnedDuckdbVersion(root)).toThrow(/found nothing/);
  });

  it("stages both mac arches and x64 elsewhere", () => {
    expect(targetsFor("darwin", {})).toEqual([{ platform: "darwin", arch: "arm64" }, { platform: "darwin", arch: "x64" }]);
    expect(targetsFor("darwin", { OPENMAUSBOT_CUA_ARCHES: "arm64", OPENMAUSBOT_CUA_ARCHES_PARTIAL: "1" })).toEqual([{ platform: "darwin", arch: "arm64" }]);
    expect(targetsFor("linux", {})).toEqual([{ platform: "linux", arch: "x64" }]);
    // The Docker build stages the image's CPU, which need not be the build host's (linux/arm64 under buildx).
    expect(targetsFor("linux", { OMB_DUCKDB_ARCH: "arm64" })).toEqual([{ platform: "linux", arch: "arm64" }]);
    expect(targetsFor("linux", { OMB_DUCKDB_ARCH: "x64" })).toEqual([{ platform: "linux", arch: "x64" }]);
    expect(() => targetsFor("linux", { OMB_DUCKDB_ARCH: "amd64" })).toThrow(/OMB_DUCKDB_ARCH/);
    expect(targetsFor("win32", { OMB_DUCKDB_ARCH: "arm64" })).toEqual([{ platform: "win32", arch: "x64" }]);
    expect(targetsFor("win32", {})).toEqual([{ platform: "win32", arch: "x64" }]);
  });
});

describe("staging from an install", () => {
  it("copies the three packages into a per-target tree that verifies", async () => {
    const { root } = flatInstall();
    const staged = await stageDuckdb({ root, targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null });
    const tree = path.join(root, "dist-native", "duckdb", "linux-x64");
    expect(staged).toEqual([tree]);
    const scope = path.join(tree, "node_modules", "@duckdb");
    expect(fs.readdirSync(scope).sort()).toEqual(["node-api", "node-bindings", "node-bindings-linux-x64"]);
    expect(fs.readFileSync(path.join(scope, "node-bindings-linux-x64", "libduckdb.so"), "utf8")).toBe("lib");
    expect(fs.lstatSync(path.join(scope, "node-api")).isSymbolicLink()).toBe(false);
    // The chart rasteriser rides along, under its own scope, by target triple.
    const resvg = path.join(tree, "node_modules", "@resvg");
    expect(fs.readdirSync(resvg).sort()).toEqual(["resvg-js", "resvg-js-linux-x64-gnu"]);
    expect(fs.existsSync(path.join(resvg, "resvg-js-linux-x64-gnu", "resvgjs.linux-x64-gnu.node"))).toBe(true);
    // So does the 1Password SDK, with the WebAssembly core it reads from beside itself.
    const onePassword = path.join(tree, "node_modules", "@1password");
    expect(fs.readdirSync(onePassword).sort()).toEqual(["sdk", "sdk-core"]);
    expect(fs.existsSync(path.join(onePassword, "sdk-core", "nodejs", "core_bg.wasm"))).toBe(true);
    await verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN);
    fs.rmSync(path.join(resvg, "resvg-js-linux-x64-gnu"), { recursive: true });
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN)).rejects.toThrow(/resvg-js-linux-x64-gnu/);
  });

  it("stages Grok Build's SDK, the platform package the host lacks at its pin, and zod, when package.json pins the SDK", async () => {
    const { root, nodeModules } = flatInstall();
    const SDK_PIN = "6.6.6";
    expect(pinnedCursorSdkVersion(root)).toBeNull();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@duckdb/node-api": PIN, "@resvg/resvg-js": RESVG_PIN, "@1password/sdk": OP_PIN, "@cursor/sdk": SDK_PIN } }));
    writePackage(path.join(nodeModules, "@cursor", "sdk"), "sdk", SDK_PIN, { "dist/cjs/index.js": "module.exports = {};" }, "@cursor");
    fs.mkdirSync(path.join(nodeModules, "zod"), { recursive: true });
    fs.writeFileSync(path.join(nodeModules, "zod", "package.json"), JSON.stringify({ name: "zod", version: "4.0.0" }));
    const packed = [];
    const pack = async (name, version, cache, scope) => {
      packed.push(`${scope}/${name}@${version}`);
      const directory = path.join(cache, `${name}-${version}`);
      writePackage(directory, name, version, { "bin/cursorsandbox": "x", "bin/rg": "x", "vendor/tree-sitter/binding.node": "x", "vendor/tree-sitter-bash/binding.node": "x" }, scope);
      return directory;
    };
    const [tree] = await stageDuckdb({ root, targets: [{ platform: "linux", arch: "x64" }], pack, sign: false, log: null });
    expect(packed).toEqual([`@cursor/${cursorPlatformPackage("linux", "x64")}@${SDK_PIN}`]);
    expect(fs.readdirSync(path.join(tree, "node_modules", "@cursor")).sort()).toEqual(["sdk", "sdk-linux-x64"]);
    expect(fs.existsSync(path.join(tree, "node_modules", "zod", "package.json"))).toBe(true);
    await verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN, SDK_PIN);
    fs.rmSync(path.join(tree, "node_modules", "@cursor", "sdk-linux-x64", "bin", "rg"));
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN, SDK_PIN)).rejects.toThrow(/bin[\\/]rg/);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@cursor/sdk": "^6.6.6" } }));
    expect(() => pinnedCursorSdkVersion(root)).toThrow(/exact x\.y\.z version/);
  });

  it("stages the Claude Agent SDK unmodified with its licence when package.json pins it, and refuses a tree without it", async () => {
    const { root, nodeModules } = flatInstall();
    const CLAUDE_PIN = "0.3.321";
    expect(pinnedClaudeSdkVersion(root)).toBeNull();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@duckdb/node-api": PIN, "@resvg/resvg-js": RESVG_PIN, "@1password/sdk": OP_PIN, "@anthropic-ai/claude-agent-sdk": CLAUDE_PIN } }));
    writePackage(path.join(nodeModules, "@anthropic-ai", "claude-agent-sdk"), "claude-agent-sdk", CLAUDE_PIN, { "sdk.mjs": "export {};", "LICENSE.md": "licence" }, "@anthropic-ai");
    const [tree] = await stageDuckdb({ root, targets: [{ platform: "linux", arch: "x64" }], pack: async () => { throw new Error("nothing to fetch"); }, sign: false, log: null });
    const staged = path.join(tree, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    expect(fs.readFileSync(path.join(staged, "LICENSE.md"), "utf8")).toBe("licence");
    await verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN, null, CLAUDE_PIN);
    fs.rmSync(path.join(staged, "LICENSE.md"));
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN, null, CLAUDE_PIN)).rejects.toThrow(/LICENSE\.md/);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@anthropic-ai/claude-agent-sdk": "^0.3.321" } }));
    expect(() => pinnedClaudeSdkVersion(root)).toThrow(/exact x\.y\.z version/);
  });

  it("finds the 1Password core beside the SDK in pnpm's store, and refuses a tree without the core it needs", async () => {
    const root = temporary("omb-duckdb-pnpm-1p-");
    const nodeModules = path.join(root, "node_modules");
    const store = path.join(nodeModules, ".pnpm", `@1password+sdk@${OP_PIN}`, "node_modules", "@1password");
    writePackage(path.join(store, "sdk"), "sdk", OP_PIN, {}, "@1password");
    const core = path.join(nodeModules, ".pnpm", `@1password+sdk-core@${OP_PIN}`, "node_modules", "@1password", "sdk-core");
    writePackage(core, "sdk-core", OP_PIN, {}, "@1password");
    fs.symlinkSync(core, path.join(store, "sdk-core"), "dir");
    fs.mkdirSync(path.join(nodeModules, "@1password"));
    fs.symlinkSync(path.join(store, "sdk"), path.join(nodeModules, "@1password", "sdk"), "dir");
    expect(installedPackage(nodeModules, "sdk", "@1password", ["sdk"])).toBe(fs.realpathSync(path.join(store, "sdk")));
    expect(installedPackage(nodeModules, "sdk-core", "@1password", ["sdk"])).toBe(fs.realpathSync(core));

    const { root: other } = flatInstall({ onePasswordCore: "7.7.6" });
    await expect(stageDuckdb({ root: other, targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null }))
      .rejects.toThrow(/sdk-core .* is 7\.7\.6; @1password\/sdk needs 7\.7\.7/);
  });

  it("finds the packages through pnpm's store links", () => {
    const root = temporary("omb-duckdb-pnpm-");
    const nodeModules = path.join(root, "node_modules");
    const store = path.join(nodeModules, ".pnpm");
    const api = path.join(store, `@duckdb+node-api@${PIN}`, "node_modules", "@duckdb");
    const bindings = path.join(store, `@duckdb+node-bindings@${PIN}`, "node_modules", "@duckdb");
    const native = path.join(store, `@duckdb+node-bindings-linux-x64@${PIN}`, "node_modules", "@duckdb");
    writePackage(path.join(api, "node-api"), "node-api", PIN, {});
    writePackage(path.join(bindings, "node-bindings"), "node-bindings", PIN, {});
    writePackage(path.join(native, "node-bindings-linux-x64"), "node-bindings-linux-x64", PIN, {});
    fs.symlinkSync(path.join(bindings, "node-bindings"), path.join(api, "node-bindings"), "dir");
    fs.symlinkSync(path.join(native, "node-bindings-linux-x64"), path.join(bindings, "node-bindings-linux-x64"), "dir");
    fs.mkdirSync(path.join(nodeModules, "@duckdb"));
    fs.symlinkSync(path.join(api, "node-api"), path.join(nodeModules, "@duckdb", "node-api"), "dir");

    expect(installedPackage(nodeModules, "node-api")).toBe(fs.realpathSync(path.join(api, "node-api")));
    expect(installedPackage(nodeModules, "node-bindings")).toBe(fs.realpathSync(path.join(bindings, "node-bindings")));
    expect(installedPackage(nodeModules, "node-bindings-linux-x64")).toBe(fs.realpathSync(path.join(native, "node-bindings-linux-x64")));
    expect(installedPackage(nodeModules, "node-bindings-win32-x64")).toBeNull();
    expect(installedPackage(path.join(root, "nowhere"), "node-api")).toBeNull();
  });

  it("refuses an installed package whose version is not the pin", async () => {
    const { root } = flatInstall({ version: "9.9.8-r.1" });
    await expect(stageDuckdb({ root, targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null }))
      .rejects.toThrow(/node-api at .* is 9\.9\.8-r\.1; package\.json pins 9\.9\.9-r\.9/);
  });

  it("fetches a platform package the install lacks, at the pinned version only", async () => {
    const { root } = flatInstall();
    const packed = [];
    const pack = async (name, version, cache, scope = "@duckdb") => {
      packed.push({ name, version, cache, scope });
      const directory = path.join(cache, `${name}-${version}`);
      if (scope === "@resvg") writePackage(directory, name, version, { "resvgjs.win32-x64-msvc.node": "node" }, scope);
      else writePackage(directory, name, version, { "duckdb.node": "node", "duckdb.dll": "lib" });
      return directory;
    };
    const staged = await stageDuckdb({ root, targets: [{ platform: "win32", arch: "x64" }], pack, sign: false, log: null });
    const cache = path.join(root, "node_modules", ".cache", "openmausbot", "duckdb");
    // Both native packages the host lacks are fetched, each at its own pin.
    expect(packed).toEqual([
      { name: "node-bindings-win32-x64", version: PIN, cache, scope: "@duckdb" },
      { name: "resvg-js-win32-x64-msvc", version: RESVG_PIN, cache, scope: "@resvg" },
    ]);
    await verifyDuckdbTree(staged[0], "win32", "x64", PIN, RESVG_PIN);

    const wrong = async (name, version, cache) => {
      const directory = path.join(cache, `${name}-other`);
      writePackage(directory, name, "9.9.9-r.8", { "duckdb.node": "node", "duckdb.dll": "lib" });
      return directory;
    };
    await expect(stageDuckdb({ root, targets: [{ platform: "win32", arch: "x64" }], pack: wrong, sign: false, log: null }))
      .rejects.toThrow(/is 9\.9\.9-r\.8; package\.json pins/);
  });

  it("never fetches node-api or node-bindings: those must be installed", async () => {
    const { root, scope } = flatInstall();
    fs.rmSync(path.join(scope, "node-bindings"), { recursive: true });
    await expect(stageDuckdb({ root, targets: [{ platform: "linux", arch: "x64" }], pack: async () => { throw new Error("must not pack"); }, sign: false, log: null }))
      .rejects.toThrow(/node-bindings is not installed/);
  });
});

describe("verifying a tree", () => {
  async function stagedTree() {
    const { root } = flatInstall();
    const [tree] = await stageDuckdb({ root, targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null });
    return { tree, native: path.join(tree, "node_modules", "@duckdb", "node-bindings-linux-x64") };
  }

  it("fails on a missing binding, a missing library, a link, or another version", async () => {
    const { tree, native } = await stagedTree();
    await verifyDuckdbTree(tree, "linux", "x64", PIN);
    await expect(verifyDuckdbTree(tree, "linux", "x64", "9.9.9-r.1")).rejects.toThrow(/pins 9\.9\.9-r\.1/);
    await expect(verifyDuckdbTree(tree, "linux", "arm64", PIN)).rejects.toThrow(/missing: .*node-bindings-linux-arm64/);
    fs.renameSync(path.join(native, "duckdb.node"), path.join(native, "duckdb.node.bak"));
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN)).rejects.toThrow(/duckdb\.node.*missing|missing: .*duckdb\.node/);
    fs.symlinkSync(path.join(native, "duckdb.node.bak"), path.join(native, "duckdb.node"));
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN)).rejects.toThrow(/regular file/);
    fs.unlinkSync(path.join(native, "duckdb.node"));
    fs.renameSync(path.join(native, "duckdb.node.bak"), path.join(native, "duckdb.node"));
    fs.unlinkSync(path.join(native, "libduckdb.so"));
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN)).rejects.toThrow(/libduckdb\.so/);
  });

  it("fails without the 1Password core's WebAssembly, or with another SDK version", async () => {
    const { tree } = await stagedTree();
    await verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN);
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, "7.7.8")).rejects.toThrow(/@1password\/sdk .* pins 7\.7\.8/);
    fs.unlinkSync(path.join(tree, "node_modules", "@1password", "sdk-core", "nodejs", "core_bg.wasm"));
    await expect(verifyDuckdbTree(tree, "linux", "x64", PIN, RESVG_PIN, OP_PIN)).rejects.toThrow(/core_bg\.wasm/);
  });
});

// Real Mach-O fixtures: /usr/bin binaries are arm64e, not arm64, so compile.
const canBuildMachO = process.platform === "darwin" && fs.existsSync("/usr/bin/lipo") && spawnSync("cc", ["--version"]).status === 0;

describe.skipIf(!canBuildMachO)("macOS slices", () => {
  const binaries = {};
  let directory;
  const archs = (file) => execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim();

  beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "omb-duckdb-macho-"));
    fs.writeFileSync(path.join(directory, "main.c"), "int main(void) { return 0; }\n");
    for (const arch of ["arm64", "x86_64"]) {
      binaries[arch] = path.join(directory, arch);
      execFileSync("cc", ["-arch", arch, "-o", binaries[arch], path.join(directory, "main.c")]);
    }
    binaries.fat = path.join(directory, "fat");
    execFileSync("/usr/bin/lipo", ["-create", binaries.arm64, binaries.x86_64, "-output", binaries.fat]);
  });

  it.each([["arm64", "arm64"], ["x64", "x86_64"]])("keeps only the %s slice of the universal dylib and binding, signed", async (arch, lipoArch) => {
    const fat = fs.readFileSync(binaries.fat);
    const { root } = flatInstall({ platform: "darwin", arch, nativeFiles: { "duckdb.node": fat, "libduckdb.dylib": fat }, resvgBinary: fs.readFileSync(binaries[lipoArch]) });
    const [tree] = await stageDuckdb({ root, targets: [{ platform: "darwin", arch }], sign: true, log: null });
    const native = path.join(tree, "node_modules", "@duckdb", platformPackage("darwin", arch));
    expect(archs(path.join(native, "libduckdb.dylib"))).toBe(lipoArch);
    expect(archs(path.join(native, "duckdb.node"))).toBe(lipoArch);
    expect(spawnSync("/usr/bin/codesign", ["--verify", path.join(native, "libduckdb.dylib")]).status).toBe(0);
    await verifyDuckdbTree(tree, "darwin", arch, PIN);
  });

  it("rejects a tree whose dylib stayed universal or is not Mach-O", async () => {
    const fat = fs.readFileSync(binaries.fat);
    const { root, scope } = flatInstall({ platform: "darwin", arch: "arm64", nativeFiles: { "duckdb.node": fat, "libduckdb.dylib": fat }, resvgBinary: fs.readFileSync(binaries.arm64) });
    const tree = path.join(root, "dist-native", "duckdb", "darwin-arm64");
    fs.cpSync(path.join(root, "node_modules"), path.join(tree, "node_modules"), { recursive: true });
    await expect(verifyDuckdbTree(tree, "darwin", "arm64", PIN)).rejects.toThrow(/is \[(?:arm64 x86_64|x86_64 arm64)\], must be exactly arm64/);
    fs.writeFileSync(path.join(tree, "node_modules", "@duckdb", "node-bindings-darwin-arm64", "libduckdb.dylib"), "not a binary");
    fs.copyFileSync(binaries.arm64, path.join(tree, "node_modules", "@duckdb", "node-bindings-darwin-arm64", "duckdb.node"));
    await expect(verifyDuckdbTree(tree, "darwin", "arm64", PIN)).rejects.toThrow(/not a Mach-O/);
    expect(scope).toBeTruthy();
  });

  it("fails staging when the binary lacks the app's arch", async () => {
    const only = fs.readFileSync(binaries.x86_64);
    const { root } = flatInstall({ platform: "darwin", arch: "arm64", nativeFiles: { "duckdb.node": only, "libduckdb.dylib": only }, resvgBinary: only });
    await expect(stageDuckdb({ root, targets: [{ platform: "darwin", arch: "arm64" }], sign: false, log: null })).rejects.toThrow(/no arm64 slice/);
  });
});
