// Antigravity's quota, read with Google's own CLI: `agy usage --json` prints the signed-in account's 5-hour and weekly
// windows. It runs the same executable and profile the account's turns use, so the reading is that account's.
import { execFile } from "node:child_process";
import { lstat, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";

import { parseVersionTriple, versionAtLeast } from "./drivers/acp/version-probe.ts";
import { prepareAntigravityProfile } from "./drivers/antigravity-acp.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "./drivers/antigravity-profile-paths.ts";
import { resolveAntigravityRuntime } from "./drivers/antigravity-runtime.ts";
import { antigravityCliProcessGate } from "./drivers/antigravity.ts";
import { augmentedPath } from "./env-path.ts";

const USAGE_TIMEOUT_MS = 20_000;
const USAGE_MAX_BUFFER = 1_000_000;
/** `agy usage` is a subcommand from 1.5.22; 1.5.16 to 1.5.21 answer the same report to the `/usage` slash command. */
const USAGE_SUBCOMMAND = [1, 5, 22] as const;
const USAGE_SLASH_COMMAND = [1, 5, 16] as const;

/** The CLI answered that no Google account is signed in. */
export class AntigravityUsageSignedOut extends Error {}

/** The arguments that print the usage report as JSON for this CLI version, or null for one too old to print it. */
export function antigravityUsageArgs(version: string | null): string[] | null {
  const triple = version ? parseVersionTriple(version) : null;
  if (!triple || versionAtLeast(triple, [...USAGE_SUBCOMMAND])) return ["usage", "--json"];
  if (versionAtLeast(triple, [...USAGE_SLASH_COMMAND])) return ["-p", "/usage", "--output-format", "json"];
  return null;
}

/** The CLI has no `--gemini-dir` outside `acp` and keeps its data in `~/.gemini/antigravity-cli`, so the usage read gets
 * a home of its own inside the profile whose data folder is the one `acp` uses there. */
export async function antigravityUsageHome(profileDirectory: string): Promise<string> {
  const home = join(profileDirectory, "usage-home");
  const gemini = join(home, ".gemini");
  await mkdir(gemini, { recursive: true, mode: 0o700 });
  for (const [name, target] of [["antigravity-cli", ANTIGRAVITY_APP_DATA_DIR], ["config", "config"]] as const) {
    const link = join(gemini, name);
    if (await lstat(link).then(() => true, () => false)) continue;
    await mkdir(join(profileDirectory, target), { recursive: true, mode: 0o700 });
    // Two reads at once can both find the link missing: the one that loses finds it made.
    await symlink(join(profileDirectory, target), link, "junction").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  return home;
}

/** The parsed JSON report, or null when the account runs the retired Classic runtime or a CLI too old to report usage. */
export async function readAntigravityUsage(instanceId: string, cli: string | undefined, baseEnv: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  // The same PATH turns search, so an agy from Homebrew or ~/.local/bin is found when the app was opened from the Dock.
  const env = { ...baseEnv, PATH: augmentedPath() };
  const runtime = await resolveAntigravityRuntime(cli, env);
  if (runtime.harnessPath !== null) return null;
  const args = antigravityUsageArgs(runtime.version);
  if (!args) return null;
  const profile = await prepareAntigravityProfile({ instanceId, runtime, baseEnv: env });
  const home = await antigravityUsageHome(profile.directory);
  const track = await antigravityCliProcessGate(instanceId);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(runtime.executablePath, args, {
      env: { ...profile.environment, HOME: home, USERPROFILE: home },
      cwd: profile.directory,
      timeout: USAGE_TIMEOUT_MS,
      maxBuffer: USAGE_MAX_BUFFER,
      windowsHide: true,
    }, (error, out, err) => {
      if (error) reject(/sign in/iu.test(String(err)) ? new AntigravityUsageSignedOut(String(err).trim()) : error);
      else resolve(String(out));
    });
    track(child);
  });
  return JSON.parse(stdout) as unknown;
}
