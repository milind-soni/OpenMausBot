// The retired Classic runtime (the pinned agy_acp_server): a computer that has it is never started on it. Every account
// that names no program of its own runs Google's CLI, which the updater installs in its place.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { resolveAntigravityReleaseAsset } from "./antigravity-release.ts";

const WINDOWS = process.platform === "win32";
const pinned = resolveAntigravityReleaseAsset();
const scratch: string[] = [];
const CLI_ID = "c".repeat(64);
const CHANNEL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/";

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

function dataFolder(): string {
  const baseDir = mkdtempSync(join(tmpdir(), "omb-antigravity-opt-in-"));
  scratch.push(baseDir);
  return baseDir;
}

/** A data folder with the pinned release (sparse files of its sizes), and optionally an active CLI release and a CLI
 * sign-in beside the pinned one for one account. */
function computer(options: { pinned?: boolean; cli?: boolean; cliSignIn?: boolean } = {}) {
  const baseDir = dataFolder();
  const root = join(baseDir, "tools", "antigravity-acp", `${process.platform}-${process.arch}`);
  const pinnedDir = join(root, "versions", pinned!.sha256);
  if (options.pinned !== false) {
    mkdirSync(pinnedDir, { recursive: true });
    for (const file of [pinned!.executable, pinned!.harness]) {
      writeFileSync(join(pinnedDir, file.name), "");
      truncateSync(join(pinnedDir, file.name), file.bytes);
      chmodSync(join(pinnedDir, file.name), 0o755);
    }
    writeFileSync(join(pinnedDir, ".install-complete.json"), JSON.stringify({ sha256: pinned!.sha256, version: pinned!.version, executable: pinned!.executable, harness: pinned!.harness }));
  }
  const started = join(baseDir, "cli-started");
  if (options.cli) {
    const cliDir = join(root, "versions", CLI_ID);
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, "antigravity"), `#!/bin/sh\ntouch ${JSON.stringify(started)}\necho 1.5.15\n`, { mode: 0o755 });
    writeFileSync(join(cliDir, ".install-complete.json"), JSON.stringify({ releaseId: CLI_ID, version: "1.5.15", executable: { name: "antigravity", bytes: statSync(join(cliDir, "antigravity")).size }, harness: null }));
    writeFileSync(join(root, "active.json"), JSON.stringify({ releaseId: CLI_ID }));
  }
  if (options.cliSignIn) {
    const profile = join(baseDir, "providers", "antigravity", "a".repeat(64), "antigravity-acp");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "antigravity-oauth-token"), "{}");
    writeFileSync(join(profile, "acp_token.json"), "{}");
  }
  return { baseDir, pinnedDir, started };
}

const latestRelease = async () => ({ version: "1.5.15", url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.15-1/x", sha512: "0".repeat(128), executable: { name: "antigravity" }, format: "tar.gz" as const });

/** Every address asked, each answered 404. */
function recordingFetch() {
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    asked.push(String(url));
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  return { asked, fetchImpl };
}

describe.skipIf(!pinned || WINDOWS)("a computer that has the Classic runtime", () => {
  it("reads OMB_ANTIGRAVITY_NATIVE_CLI only when it is exactly 1", async () => {
    expect((await import("./antigravity-cli-install.ts")).ANTIGRAVITY_CLI_FIRST).toBe(false);
    for (const value of ["0", "true", "yes", ""]) {
      vi.stubEnv("OMB_ANTIGRAVITY_NATIVE_CLI", value);
      vi.resetModules();
      expect((await import("./antigravity-cli-install.ts")).ANTIGRAVITY_CLI_FIRST, value).toBe(false);
    }
  });

  it("never starts it: until the CLI is here every account asks for it, and the updater offers the move from its version", async () => {
    const runtime = await import("./antigravity-runtime.ts");
    const { baseDir, pinnedDir } = computer({ cliSignIn: true });
    for (const cli of ["agy", undefined, "agy_acp_server", "antigravity"]) {
      await expect(runtime.resolveAntigravityRuntime(cli, { PATH: "" }, baseDir), String(cli)).rejects.toThrow("The Google Antigravity CLI is not installed yet.");
    }
    expect(await runtime.antigravityCliUpdate({ baseDir, now: Date.now() + 1e9, latest: latestRelease })).toBe(pinned!.version);
    expect(await runtime.antigravityNothingInstalled(baseDir)).toBe(false);
    expect(existsSync(pinnedDir)).toBe(true);
  });

  it("is never reinstalled: an install asks Google's CLI channel and nothing else", async () => {
    const runtime = await import("./antigravity-runtime.ts");
    const existing = computer();
    const asked = recordingFetch();
    await expect(runtime.installAntigravityRuntime({ baseDir: existing.baseDir, fetchImpl: asked.fetchImpl })).rejects.toThrow();
    expect(asked.asked.length).toBeGreaterThan(0);
    expect(asked.asked.every((url) => url.startsWith(CHANNEL))).toBe(true);
  });

  it("runs the CLI for every account once it is installed, whatever its path names, and keeps the Classic files untouched", async () => {
    const runtime = await import("./antigravity-runtime.ts");
    const { baseDir, pinnedDir, started } = computer({ cli: true, cliSignIn: true });
    for (const cli of ["agy", undefined, "agy_acp_server", "antigravity"]) {
      await expect(runtime.resolveAntigravityRuntime(cli, { PATH: "" }, baseDir), String(cli)).resolves.toMatchObject({ version: "1.5.15", harnessPath: null });
    }
    const newer = async () => ({ ...(await latestRelease()), version: "1.5.16" });
    expect(await runtime.antigravityCliUpdate({ baseDir, now: Date.now() + 2e9, latest: newer })).toBe("1.5.15");
    expect(existsSync(pinnedDir)).toBe(true);
    expect(existsSync(started)).toBe(false);
  });

  it("reads an account's sign-in from acp_token.json and starts the runtime with the environment it had", async () => {
    const acp = await import("./antigravity-acp.ts");
    const profile = await acp.prepareAntigravityProfile({
      instanceId: "classic", baseDir: dataFolder(), runtime: { executablePath: "/r/agy_acp_server.par", harnessPath: "/r/localharness_external", source: "managed", version: pinned!.version },
      baseEnv: { PATH: "/usr/bin", SSH_CONNECTION: "203.0.113.9 52144 10.0.0.2 22" },
    });
    expect(profile.tokenPath).toBe(join(profile.directory, "antigravity-acp", "acp_token.json"));
    expect(profile.environment.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();
    expect(profile.environment.SSH_CONNECTION).toBe("203.0.113.9 52144 10.0.0.2 22");
    expect(profile.environment.ANTIGRAVITY_HARNESS_PATH).toBe("/r/localharness_external");
    // A CLI sign-in file beside it does not count; the pinned runtime's own does.
    writeFileSync(join(profile.directory, "antigravity-acp", "antigravity-oauth-token"), "{\"token\":{}}");
    expect(await acp.antigravityProfileAuthenticated(profile)).toBe(false);
    writeFileSync(profile.tokenPath, "{\"refresh_token\":\"r\"}");
    expect(await acp.antigravityProfileAuthenticated(profile)).toBe(true);
  });
});
