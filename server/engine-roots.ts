import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { under } from "./bot-box/plan.ts";
import { splitCliString } from "./env-path.ts";

/** The npm prefix engines are installed and updated into. */
export function npmEnginesPrefix(dataDir: string): string {
  return join(dataDir, "tools", "npm");
}

/** Antigravity's own runtime releases, one folder per platform. */
export function antigravityRuntimesRoot(dataDir: string): string {
  return join(dataDir, "tools", "antigravity-acp");
}

/** AIs' own standalone builds the app installs without Node.js: per engine, its versions and the bin/ on PATH. */
export function standaloneEnginesRoot(dataDir: string): string {
  return join(dataDir, "tools", "standalone");
}

/** Every folder OpenMausBot installs engine code into. Only packages and releases live there, never a sign-in or a
 * setting, which is what lets the bot box show them to every turn (read-only). */
export function engineInstallRoots(dataDir: string): string[] {
  return [npmEnginesPrefix(dataDir), antigravityRuntimesRoot(dataDir), standaloneEnginesRoot(dataDir)];
}

/** A CLI the host runs but no boxed turn can start: its path sits in the data folder, which the box replaces with an
 * empty folder (bot-box/plan.ts), outside the roots above it puts back. A bare name resolves on the box's own PATH. */
export function cliOutsideBoxMounts(cli: string, dataDir: string): boolean {
  const trimmed = cli.trim();
  // resolveCliSpawn spawns the whole string when it names an existing file, so that file is what this check judges.
  const word = trimmed.includes(" ") && existsSync(trimmed) ? trimmed : (splitCliString(cli)[0] ?? "");
  if (!/[/\\]/.test(word)) return false;
  const full = resolve(word), data = resolve(dataDir);
  return under(full, data) && !engineInstallRoots(data).some((root) => under(full, root));
}
