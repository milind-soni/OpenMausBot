import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";

/** Where Antigravity keeps the full output of a tool result it cut short (`steps/<N>/output.txt`), which it then tells
 * the model to read. Only the given session's folder: another conversation's under the same profile stays unreadable. */
export function antigravitySessionOutputDirectory(profile: string, sessionId: string | null): string | undefined {
  if (sessionId === null || !/^[\w-]+$/.test(sessionId) || !existsSync(profile)) return undefined;
  return join(realpathSync.native(profile), ANTIGRAVITY_APP_DATA_DIR, "brain", sessionId, ".system_generated");
}

function antigravitySkillsDirectory(profile: string): string {
  return join(profile, ANTIGRAVITY_APP_DATA_DIR, "omb-skills");
}

export function antigravityProfileBox(profile: string): { rw: string[]; ro: string[] } {
  const skills = antigravitySkillsDirectory(profile);
  // On Linux a nested mount doesn't prevent renaming its parent. Bind the parent while allowing token replacement inside it.
  return { rw: [dirname(skills)], ro: [skills] };
}

export function ensureAntigravitySkillsDirectory(profile: string): string {
  const skills = antigravitySkillsDirectory(profile);
  for (const path of [dirname(skills), skills]) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!lstatSync(path).isDirectory()) throw new Error("Antigravity staging path must be a real directory.");
  }
  return skills;
}
