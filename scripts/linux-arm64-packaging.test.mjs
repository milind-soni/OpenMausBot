import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import afterPack from "./after-pack.mjs";
import { targetsForHost } from "./prepare-cloudflared.mjs";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join("/tmp", "omb-arm64-package-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "resources"));
  return root;
}

describe("Linux arm64 packaging", () => {
  it("selects architecture-specific resources for Linux targets", () => {
    const config = parse(fs.readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
    for (const target of config.linux.target) expect(target.arch).toEqual(["x64", "arm64"]);
    for (const name of ["cloudflared", "browser", "duckdb", "cua"]) {
      expect(config.linux.extraResources.find((entry) => entry.from.includes(`dist-native/${name}`)).from).toContain("${arch}");
    }
  });
  it("prepares cloudflared for both Linux architectures", () => {
    expect(targetsForHost("linux")).toEqual(["linux-x64", "linux-arm64"]);
  });

  it("accepts the arm64 cloudflared architecture and rejects x64", async () => {
    const appOutDir = fixture();
    const directory = path.join(appOutDir, "resources", "cloudflared");
    fs.mkdirSync(directory);
    const binary = Buffer.alloc(20);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(binary);
    binary.writeUInt16LE(183, 18);
    const executable = path.join(directory, "cloudflared");
    fs.writeFileSync(executable, binary);
    await expect(afterPack({ electronPlatformName: "linux", arch: 3, appOutDir })).rejects.toThrow(/SHA-256 verification/);
    binary.writeUInt16LE(62, 18);
    fs.writeFileSync(executable, binary);
    await expect(afterPack({ electronPlatformName: "linux", arch: 3, appOutDir })).rejects.toThrow(/wrong cloudflared target/);
  });

  it("accepts an arm64 package without the unavailable CUA driver", async () => {
    const appOutDir = fixture();
    await expect(afterPack({ electronPlatformName: "linux", arch: 3, appOutDir })).resolves.toBeUndefined();
  });

  it("installs without CUA while retaining Chromium sandbox setup", () => {
    const appRoot = fixture();
    const resources = path.join(appRoot, "resources");
    const binary = Buffer.alloc(20);
    binary.writeUInt16LE(183, 18);
    fs.writeFileSync(path.join(appRoot, "openmausbot"), binary);
    fs.writeFileSync(path.join(appRoot, "chrome-sandbox"), "fixture");
    const browser = path.join(resources, "browser-engine");
    const chrome = path.join(browser, "chrome", "chrome-headless-shell-linux64");
    fs.mkdirSync(chrome, { recursive: true });
    fs.writeFileSync(path.join(browser, "agent-browser"), "fixture");
    fs.writeFileSync(path.join(chrome, "chrome-headless-shell"), "fixture");
    fs.copyFileSync(new URL("../build/linux-openmausbot-browser.apparmor", import.meta.url), path.join(resources, "openmausbot-browser.apparmor"));
    const hook = new URL("../build/linux-after-install.sh", import.meta.url);
    const result = spawnSync("/bin/sh", [hook.pathname], {
      encoding: "utf8",
      env: { ...process.env, OPENMAUSBOT_POSTINSTALL_TEST_ROOT: appRoot },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(fs.statSync(path.join(appRoot, "chrome-sandbox")).mode & 0o7777).toBe(0o4755);
  });
});
