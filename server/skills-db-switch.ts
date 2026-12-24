// Whether this run enables the stage (a) skills.db shadow seam beside the existing JSON skill stores.
// Follows docs/design/threads-in-sqlite.md ("Switch"): server-side only (never a UI setting), off by default in
// stage (a) so skills.db is never created or opened unless explicitly opted in via OMB_SKILLS_DB=shadow.
export type SkillsDbMode = "off" | "shadow";

export const SKILLS_DB_ENV = "OMB_SKILLS_DB";
export const SKILLS_DB_RELEASE_DEFAULT: SkillsDbMode = "off";

export type SkillsDbSwitch = {
  mode: SkillsDbMode;
  source: "flipped folder" | "environment" | "release default";
};

export function skillsDbSwitch(options: {
  env?: NodeJS.ProcessEnv;
  /** True once a future stage marks the folder flipped: OMB_SKILLS_DB=off cannot disable a flipped folder. */
  flipped?: boolean;
  log?: (line: string) => void;
} = {}): SkillsDbSwitch {
  const log = options.log ?? ((line) => console.warn(line));
  const asked = (options.env ?? process.env)[SKILLS_DB_ENV]?.trim().toLowerCase();
  if (options.flipped) {
    if (asked === "off") log(`skills db: ${SKILLS_DB_ENV}=off is ignored because this folder is already flipped`);
    return { mode: "shadow", source: "flipped folder" };
  }
  if (asked === "off" || asked === "shadow") return { mode: asked, source: "environment" };
  if (asked) log(`${SKILLS_DB_ENV}=${asked} is not off or shadow; ignored`);
  return { mode: SKILLS_DB_RELEASE_DEFAULT, source: "release default" };
}

export const skillsDbShadowRequested = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[SKILLS_DB_ENV]?.trim().toLowerCase() === "shadow";
