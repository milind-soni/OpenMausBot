// The config-switches settings as config.json holds them now: read when a turn or a call needs them, so a saved change,
// from Settings, a bot or an edit to the file, applies from the next turn without a restart.
import { cacheUntilConfigChanges } from "./config.ts";
import { botsEnableImportedSkills, maxTurnToolCalls, teammateSkillsMode, warnOnce, type TeammateSkillsMode } from "./config-switches.ts";

const teammateSkillsNow = cacheUntilConfigChanges((config) => teammateSkillsMode(config.teammateSkills, warnOnce));
const maxTurnToolCallsNow = cacheUntilConfigChanges((config) => maxTurnToolCalls(config.maxTurnToolCalls, warnOnce));
const botsEnableImportedSkillsNow = cacheUntilConfigChanges((config) => botsEnableImportedSkills(config.botsEnableImportedSkills, warnOnce));

export const liveTeammateSkillsMode = (): TeammateSkillsMode => teammateSkillsNow();
export const liveMaxTurnToolCalls = (): number => maxTurnToolCallsNow();
export const liveBotsEnableImportedSkills = (): boolean => botsEnableImportedSkillsNow();
