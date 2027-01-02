import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { codexPersonalSkillRoots, codexSkillRoots } from "../imported-skills.ts";
import { deniedNativeSkills } from "../native-skill-choices.ts";
import type { SendTurnInput } from "../contracts.ts";
import { shellOff } from "./shell-off.ts";

const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/** A guest-driven turn's app-server: shell, unified exec and image reads (codex-cli 0.159.0
 * `features`) off, web search too. */
export const GUEST_CONFINED_CODEX_ARGS = [
  "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false", "-c", 'web_search="disabled"',
] as const;

export function codexShellDisabled(config: unknown): boolean {
  const features = plainRecord(plainRecord(config)?.features);
  return features?.shell_tool === false && features?.unified_exec === false && features?.view_image === false;
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Codex discovers SKILL.md under a personal root recursively (up to six levels), including oddly named folders. */
const MAX_PERSONAL_SKILL_DEPTH = 6;
const skillFilesIn = (root: string): string[] => {
  const found: string[] = [];
  const ancestors = new Set<string>();
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_PERSONAL_SKILL_DEPTH) return;
    let entries: string[];
    let path: string;
    try {
      path = realpathSync(dir);
      if (ancestors.has(path)) return;
      entries = readdirSync(dir);
    } catch { return; }
    ancestors.add(path);
    const skill = join(dir, "SKILL.md");
    if (isFile(skill)) found.push(skill);
    for (const name of entries) {
      if (name.startsWith(".") || name === "SKILL.md") continue;
      const child = join(dir, name);
      try {
        if (statSync(child).isDirectory()) walk(child, depth + 1);
      } catch {}
    }
    ancestors.delete(path);
  };
  walk(root, 0);
  return found;
};

/** `-c skills.config=[…]` selecting each SKILL.md this bot switched off by absolute path: a `name` selector would also
 * match the same-named skills linked into the turn's `.agents/skills`. codex-cli (0.163.0–0.167.0) keeps
 * `[[skills.config]]` from config.toml in effect alongside it and reads the list once per turn. When personal Codex
 * skills are off, every SKILL.md under those roots is listed the same way. */
export function codexDisabledNativeSkillArgs(
  turn: Pick<SendTurnInput, "botId" | "codexUserSkills">,
  env: Record<string, string | undefined>,
): string[] {
  const home = env.HOME ?? homedir();
  const personalOff = turn.codexUserSkills === false;
  const denied = turn.botId ? deniedNativeSkills(turn.botId) : { names: [] as string[], origins: [] as string[] };
  const deniedInRoots = denied.names.length
    ? codexSkillRoots(home, env.CODEX_HOME).flatMap((root) => denied.names.map((name) => join(root, name, "SKILL.md")))
    : [];
  const personal = personalOff
    ? codexPersonalSkillRoots(home, env.CODEX_HOME).flatMap(skillFilesIn)
    : [];
  const files = [...new Set([...deniedInRoots, ...denied.origins, ...personal])].filter(isFile);
  if (!files.length) return [];
  const tables = files.map((file) => `{path=${JSON.stringify(file)},enabled=false}`).join(",");
  return ["-c", `skills.config=[${tables}]`];
}

/** Codex's own `image_gen` tool (feature `image_generation`, stable and on by default in codex-cli 0.146.0 and 0.167.0). */
export const CODEX_IMAGE_TOOL_OFF = ["-c", "features.image_generation=false"] as const;

export const CODEX_FOLLOWUP_ARGS = ["-c", 'web_search="disabled"', "-c", "features.view_image=false", ...CODEX_IMAGE_TOOL_OFF];

/** Guest or link confinement, the engine's own picture tool and per-bot native skill disables for one Codex turn. */
export function codexTurnConfigArgs(
  turn: Pick<SendTurnInput, "guestConfined" | "linkLimited" | "botId" | "noEngineImages" | "codexUserSkills">,
  env: Record<string, string | undefined>,
): string[] {
  return [
    ...(shellOff(turn) ? GUEST_CONFINED_CODEX_ARGS : []),
    ...(turn.noEngineImages ? CODEX_IMAGE_TOOL_OFF : []),
    ...codexDisabledNativeSkillArgs(turn, env),
  ];
}
