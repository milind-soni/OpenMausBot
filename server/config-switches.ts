// config.json settings for a server with many bots, each defaulting to what the server always did:
// `teammateSkills` is whether a Chief of Staff's change to its teammates' skills applies as the approval level allows
// ("apply"), always waits on the person's card ("ask"), or is refused ("off"); `maxTurnToolCalls` is how many tool calls
// one turn may make on the engines built on OpenAI-compatible chat; `botsEnableImportedSkills` lets skill_manage turn on an
// imported skill that has no warnings to review. Stored values are read leniently, so a typo here
// never sets the whole file aside: it falls back to the default with one log line. Saves are checked strictly.
import { z } from "zod";

export const TEAMMATE_SKILLS_MODES = ["apply", "ask", "off"] as const;
export type TeammateSkillsMode = (typeof TEAMMATE_SKILLS_MODES)[number];
export const DEFAULT_TEAMMATE_SKILLS: TeammateSkillsMode = "apply";

export const DEFAULT_MAX_TURN_TOOL_CALLS = 200;
export const MIN_MAX_TURN_TOOL_CALLS = 10;
export const MAX_MAX_TURN_TOOL_CALLS = 1000;

/** The tool error a Chief gets when the server has `teammateSkills` "off", in words it can pass on. */
export const TEAMMATE_SKILLS_OFF = "Changing other bots' skills is turned off on this server. Nothing was changed; the person can change a bot's skills in that bot's settings.";

/** As config.json holds them: anything, read by the functions below. */
export const configSwitchesStoredShape = { teammateSkills: z.unknown().optional(), maxTurnToolCalls: z.unknown().optional(), botsEnableImportedSkills: z.unknown().optional() };
/** As PUT /api/config takes them; null puts the default back. */
export const configSwitchesPatchShape = {
  teammateSkills: z.enum(TEAMMATE_SKILLS_MODES).nullable().optional(),
  maxTurnToolCalls: z.number().int().min(MIN_MAX_TURN_TOOL_CALLS).max(MAX_MAX_TURN_TOOL_CALLS).nullable().optional(),
  botsEnableImportedSkills: z.boolean().nullable().optional(),
};

const warned = new Set<string>();
/** One line per distinct problem, however often the value is read. */
export function warnOnce(line: string): void {
  if (warned.has(line)) return;
  warned.add(line);
  console.warn(line);
}

const shown = (value: unknown) => { try { return JSON.stringify(value)?.slice(0, 80) ?? String(value); } catch { return String(value); } };

export function teammateSkillsMode(raw: unknown, warn: (line: string) => void = () => {}): TeammateSkillsMode {
  if (raw === undefined || raw === null) return DEFAULT_TEAMMATE_SKILLS;
  const mode = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if ((TEAMMATE_SKILLS_MODES as readonly string[]).includes(mode)) return mode as TeammateSkillsMode;
  warn(`config: teammateSkills ${shown(raw)} is not "apply", "ask" or "off"; using "${DEFAULT_TEAMMATE_SKILLS}"`);
  return DEFAULT_TEAMMATE_SKILLS;
}

/** Whether a bot, or a lead bot for its teammates, may turn on an imported skill with nothing to review. Off unless true. */
export function botsEnableImportedSkills(raw: unknown, warn: (line: string) => void = () => {}): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  warn(`config: botsEnableImportedSkills ${shown(raw)} is not true or false; using false`);
  return false;
}

export function maxTurnToolCalls(raw: unknown, warn: (line: string) => void = () => {}): number {
  if (raw === undefined || raw === null) return DEFAULT_MAX_TURN_TOOL_CALLS;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warn(`config: maxTurnToolCalls ${shown(raw)} is not a number; using ${DEFAULT_MAX_TURN_TOOL_CALLS}`);
    return DEFAULT_MAX_TURN_TOOL_CALLS;
  }
  const limit = Math.min(MAX_MAX_TURN_TOOL_CALLS, Math.max(MIN_MAX_TURN_TOOL_CALLS, Math.round(raw)));
  if (limit !== raw) warn(`config: maxTurnToolCalls ${shown(raw)} is outside ${MIN_MAX_TURN_TOOL_CALLS}-${MAX_MAX_TURN_TOOL_CALLS}; using ${limit}`);
  return limit;
}
