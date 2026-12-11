import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLinuxPackage } from "./prepare-linux-package.mjs";

const created = [];

afterEach(() => {
  for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("native Linux arm64 package preparation", () => {
  it("rejects an x64 host before staging target resources", () => {
    const spawn = vi.fn();
    expect(() => prepareLinuxPackage({ platform: "linux", arch: "x64", env: {}, spawn })).toThrow(/native arm64 host/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("removes the unavailable x64 CUA sidecar but leaves Android tools to build:android-tools", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-linux-package-"));
    created.push(root);
    const cua = join(root, "dist-native", "cua-linux-x64");
    const android = join(root, "dist-native", "android-platform-tools", "linux");
    for (const directory of [cua, android]) {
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
    expect(existsSync(cua)).toBe(false);
    expect(existsSync(android)).toBe(true);
  });
});
