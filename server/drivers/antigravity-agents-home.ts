// A turn's Antigravity child gets a home of its own under the engine instance's profile: `~/.gemini` keeps the profile's
// own folders reachable by their home path, and `~/.agents/skills` links only to the person's skills this bot keeps on —
// the per-bot switches the other engines already have. One switched off has no link, so the CLI neither lists nor loads
// it, and no other bot's switch moves this bot's set. The links refresh each turn the bot sends.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { engineHomes } from "../engine-homes/engine-homes.ts";
import { engineHomesRoot } from "../engine-homes/layout.ts";
import { deniedNativeSkills } from "../native-skill-choices.ts";
import { directoryEntryState, entryExistsWithoutFollowing } from "../skill-storage.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "./antigravity-profile-paths.ts";

const BOT_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/** The bot's own home inside its engine instance's profile — per bot, so two bots on one instance never share the
 * skill links a pooled child resolves `~` through. */
export function antigravityAgentsHome(profileDirectory: string, botId: string): string {
  const key = BOT_KEY.test(botId) ? botId : createHash("sha256").update(botId).digest("hex").slice(0, 24);
  return join(profileDirectory, "agents-home", key);
}

/** `~/.gemini` folders the CLI reads by their home path even under --gemini-dir: its config (mcp_config.json) and the
 * native CLI's data. */
const GEMINI_LINKS: ReadonlyArray<readonly [string, string]> = [
  ["antigravity-cli", ANTIGRAVITY_APP_DATA_DIR],
  ["config", "config"],
];

/** The link's resolved target, or null when the name is missing or holds a real entry. */
function linkTarget(link: string): string | null {
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    return resolve(dirname(link), readlinkSync(link).replace(/^\\\\\?\\/, ""));
  } catch {
    return null;
  }
}

/** `path` is a real directory; a file or link holding the name is replaced. */
function realDirectory(path: string): void {
  if (directoryEntryState(path) === "unsafe") unlinkSync(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** `link` is a junction to `target`; a real folder or file keeps the name, a link to somewhere else is replaced. */
function linkFolder(target: string, link: string): void {
  const wanted = resolve(target);
  const current = linkTarget(link);
  if (current === wanted) return;
  if (current === null && entryExistsWithoutFollowing(link)) return;
  if (current !== null) unlinkSync(link);
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  } catch {}
}

/** Builds or refreshes the bot's home and returns it for the child's HOME and USERPROFILE. */
export function syncAntigravityAgentsHome(input: { profile: string; botId: string; personHome: string }): string {
  const home = antigravityAgentsHome(input.profile, input.botId);
  const gemini = join(home, ".gemini");
  const skills = join(home, ".agents", "skills");
  realDirectory(home);
  realDirectory(gemini);
  // `.agents` itself must be a real folder before `skills` under it is touched: a boxed turn can leave a link there
  // into a home it must not write, and checking only the leaf would follow it.
  realDirectory(dirname(skills));
  realDirectory(skills);
  for (const [name, target] of GEMINI_LINKS) {
    realDirectory(join(input.profile, target));
    linkFolder(join(input.profile, target), join(gemini, name));
  }
  const personSkills = join(input.personHome, ".agents", "skills");
  const denied = new Set(deniedNativeSkills(input.botId).names);
  const wanted = new Map<string, string>();
  try {
    for (const name of readdirSync(personSkills)) {
      if (denied.has(name)) continue;
      const source = join(personSkills, name);
      try {
        if (statSync(source).isDirectory()) wanted.set(name, resolve(source));
      } catch {}
    }
  } catch {}
  // Only links ever leave: ours to a skill now off or gone, and any a boxed turn placed itself. Real folders are the
  // bot's own and keep their names.
  for (const name of readdirSync(skills)) {
    const link = join(skills, name);
    const current = linkTarget(link);
    if (current === null) continue;
    if (current === wanted.get(name)) {
      wanted.delete(name);
      continue;
    }
    // A denied link that cannot be removed must fail the refresh, not ride along into the child.
    try {
      unlinkSync(link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const [name, target] of wanted) {
    const link = join(skills, name);
    if (entryExistsWithoutFollowing(link)) continue;
    try {
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return home;
}

/** The home a turn's spawn resolves `~` through: its audience's on a Team Cloud, where engineHomes re-homes every bot
 * spawn (and this file's per-bot home is never read), else the env's own. */
export function antigravitySpawnSkillsHome(env: Record<string, string | undefined>): string | undefined {
  const place = engineHomes.place(), scope = engineHomes.scope();
  return place && scope ? join(engineHomesRoot(place.dataDir), scope) : env.HOME ?? env.USERPROFILE;
}

/** The part of the spawn contract a switched skill changes: what `~/.agents/skills` holds, so a switch ends a pooled
 * process that scanned the old set. */
export function antigravityAgentsSkillsFingerprint(home: string | undefined): string {
  const hash = createHash("sha256").update("\0agents-skills\0");
  if (home) {
    try {
      const skills = join(home, ".agents", "skills");
      for (const name of readdirSync(skills).sort()) {
        hash.update(name).update("\0");
        try {
          hash.update(readlinkSync(join(skills, name)));
        } catch {}
        hash.update("\0");
      }
    } catch {}
  }
  return hash.digest("hex");
}
