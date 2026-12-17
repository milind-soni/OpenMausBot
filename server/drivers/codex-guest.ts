import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { codexSkillRoots } from "../imported-skills.ts";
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

/** `-c skills.config=[…]` selecting each SKILL.md this bot switched off by absolute path: a `name` selector would also
 * match the same-named skills linked into the turn's `.agents/skills`. codex-cli (0.163.0–0.167.0) keeps
 * `[[skills.config]]` from config.toml in effect alongside it and reads the list once per turn. */
export function codexDisabledNativeSkillArgs(botId: string | undefined, env: Record<string, string | undefined>): string[] {
  if (!botId) return [];
  const denied = deniedNativeSkills(botId);
  const inRoots = codexSkillRoots(env.HOME ?? homedir(), env.CODEX_HOME).flatMap((root) => denied.names.map((name) => join(root, name, "SKILL.md")));
  const files = [...new Set([...inRoots, ...denied.origins])].filter(isFile);
  if (!files.length) return [];
  const tables = files.map((file) => `{path=${JSON.stringify(file)},enabled=false}`).join(",");
  return ["-c", `skills.config=[${tables}]`];
}

/** Codex's own `image_gen` tool (feature `image_generation`, stable and on by default in codex-cli 0.146.0 and 0.167.0). */
export const CODEX_IMAGE_TOOL_OFF = ["-c", "features.image_generation=false"] as const;

/** codex-cli's unified exec helper cannot start on Windows ("Failed to create unified exec process:
 * helper_unknown_error: setup refresh had errors"), so Windows turns run with the feature off and the classic
 * exec tool instead. */
export const CODEX_UNIFIED_EXEC_OFF = ["-c", "features.unified_exec=false"] as const;

export const onWindows = (env: Record<string, string | undefined>): boolean => env.OS === "Windows_NT";

/** Guest or link confinement, the engine's own picture tool, Windows's broken unified exec and per-bot native
 * skill disables for one Codex turn. */
export function codexTurnConfigArgs(turn: Pick<SendTurnInput, "guestConfined" | "linkLimited" | "botId" | "noEngineImages">, env: Record<string, string | undefined>): string[] {
  const confined = shellOff(turn);
  return [
    ...(confined ? GUEST_CONFINED_CODEX_ARGS : []),
    // Confined turns already switch unified exec off; other Windows turns need the same, or the shell fails.
    ...(!confined && onWindows(env) ? CODEX_UNIFIED_EXEC_OFF : []),
    ...(turn.noEngineImages ? CODEX_IMAGE_TOOL_OFF : []),
    ...codexDisabledNativeSkillArgs(turn.botId, env),
  ];
}
