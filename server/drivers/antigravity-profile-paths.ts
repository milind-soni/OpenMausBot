import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";

/** Where Antigravity keeps the full output of a tool result it cut short (`steps/<N>/output.txt`), which it then tells
 * the model to read. Only the given session's folder: another conversation's under the same profile stays unreadable. */
export function antigravitySessionOutputDirectory(profile: string, sessionId: string | null): string | undefined {
  if (sessionId === null || !/^[\w-]+$/.test(sessionId) || !existsSync(profile)) return undefined;
  return join(realpathSync.native(profile), ANTIGRAVITY_APP_DATA_DIR, "brain", sessionId, ".system_generated");
}

// Google's native CLI blocks read_file inside --app-data-dir (antigravity-acp), while the legacy packaged harness
// only allows reading under antigravity-acp, config/skills, and antigravity-cli/skills.
export function antigravitySkillsDirectory(profile: string, nativeCli = true): string {
  return nativeCli ? join(profile, "omb-skills") : join(profile, ANTIGRAVITY_APP_DATA_DIR, "omb-skills");
}

export function antigravityProfileBox(profile: string, nativeCli = true): { rw?: string[]; ro: string[] } {
  const skills = antigravitySkillsDirectory(profile, nativeCli);
  if (nativeCli) return { ro: [skills] };
  // On Linux a nested mount doesn't prevent renaming its parent. Bind the parent while allowing token replacement inside it.
  return { rw: [dirname(skills)], ro: [skills] };
}

export function ensureRealProfileDirectory(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error("Antigravity staging path must be a real directory.");
}

export function ensureAntigravitySkillsDirectory(profile: string, nativeCli = true): string {
  const skills = antigravitySkillsDirectory(profile, nativeCli);
  for (const path of nativeCli ? [skills] : [dirname(skills), skills]) {
    ensureRealProfileDirectory(path);
  }
  return skills;
}
