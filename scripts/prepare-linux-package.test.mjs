import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLinuxPackage } from "./prepare-linux-package.mjs";

const root = new URL("../", import.meta.url);
const stale = [join(root.pathname, "dist-native", "cua-linux-x64"), join(root.pathname, "dist-native", "android-platform-tools", "linux")];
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

  it("stages arm64 resources and removes unavailable x64 sidecars", () => {
    for (const directory of stale) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "stale"), "x64");
      created.push(directory);
    }
    const spawn = vi.fn(() => ({ status: 0 }));
    const result = prepareLinuxPackage({ platform: "linux", arch: "arm64", env: { KEEP: "value" }, spawn });
    expect(result.status).toBe(0);
    expect(spawn).toHaveBeenCalledWith("pnpm", ["package:prepare"], {
      env: { KEEP: "value", OMB_PACKAGE_LINUX_ARCH: "arm64", OMB_DUCKDB_ARCH: "arm64" },
      stdio: "inherit",
    });
    for (const directory of stale) expect(existsSync(directory)).toBe(false);
  });
});
