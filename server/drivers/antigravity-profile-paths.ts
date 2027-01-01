import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";

/** Where Antigravity keeps the full output of a tool result it cut short (`steps/<N>/output.txt`), which it then tells
 * the model to read. Only the given session's folder: another conversation's under the same profile stays unreadable. */
export function antigravitySessionOutputDirectory(profile: string, sessionId: string | null): string | undefined {
  if (sessionId === null || !/^[\w-]+$/.test(sessionId) || !existsSync(profile)) return undefined;
  return join(realpathSync.native(profile), ANTIGRAVITY_APP_DATA_DIR, "brain", sessionId, ".system_generated");
}

/** Where staged skills go, by runtime. agy_acp_server's pre-tool hook lets the agent read only the turn's folder,
 * antigravity-acp and its own skill folders. Google's native CLI refuses every read under its app-data folder ("Matches
 * hardcoded system protection boundary rule") but reads the rest of the profile. Neither discovers skills in either. */
function antigravitySkillsDirectory(profile: string, nativeCli: boolean): string {
  return nativeCli ? join(profile, "omb-skills") : join(profile, ANTIGRAVITY_APP_DATA_DIR, "omb-skills");
}

export function antigravityProfileBox(profile: string): { rw: string[]; ro: string[] } {
  // On Linux a nested mount doesn't prevent renaming its parent. Bind the parent while allowing token replacement inside it.
  return { rw: [join(profile, ANTIGRAVITY_APP_DATA_DIR)], ro: [antigravitySkillsDirectory(profile, false), antigravitySkillsDirectory(profile, true)] };
}

export async function ensureAntigravitySkillsDirectory(profile: string, nativeCli: boolean): Promise<string> {
  const skills = antigravitySkillsDirectory(profile, nativeCli);
  for (const path of nativeCli ? [skills] : [dirname(skills), skills]) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Antigravity staging path must be a real directory.");
  }
  return skills;
}
