import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLinuxPackage } from "./prepare-linux-package.mjs";

const created = [];

afterEach(() => {
  for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it("configures both Linux architectures for every desktop package target", () => {
  const config = parse(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  expect(config.linux.target).toEqual([
    { target: "AppImage", arch: ["x64", "arm64"] },
    { target: "deb", arch: ["x64", "arm64"] },
    { target: "rpm", arch: ["x64", "arm64"] },
  ]);
});

describe.skipIf(process.platform !== "linux")("native Linux arm64 package preparation", () => {
  it("rejects an x64 host before staging target resources", () => {
    const spawn = vi.fn();
    expect(() => prepareLinuxPackage({ platform: "linux", arch: "x64", env: {}, spawn })).toThrow(/native arm64 host/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("stages arm64 resources and removes unavailable x64 sidecars", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-linux-package-"));
    created.push(root);
    const stale = [join(root, "dist-native", "cua-linux-x64"), join(root, "dist-native", "android-platform-tools", "linux")];
    for (const directory of stale) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "stale"), "x64");
    }
    const spawn = vi.fn(() => ({ status: 0 }));
    const result = prepareLinuxPackage({ platform: "linux", arch: "arm64", env: { KEEP: "value" }, spawn, root });
    expect(result.status).toBe(0);
    expect(spawn).toHaveBeenCalledWith("pnpm", ["package:prepare"], {
      env: { KEEP: "value", OMB_PACKAGE_LINUX_ARCH: "arm64", OMB_DUCKDB_ARCH: "arm64" },
      stdio: "inherit",
    });
    for (const directory of stale) expect(existsSync(directory)).toBe(false);
  });
});
