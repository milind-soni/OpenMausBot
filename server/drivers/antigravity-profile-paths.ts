import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";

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
