import type { DepartmentBotDefaults } from "../shared/departments.ts";
import type { BotDefaultsProfile, NewBotDefaults } from "./new-bot-defaults.ts";

/** Combines workspace new-bot defaults with a department's own defaults.
 * Department defaults override workspace defaults for modelSelection, approvalMode, mcpServers, and soul.
 * Explicit fields sent in the POST /api/bots request body (or body.settings) still override both via resolveBotCreationDefaults. */
export function mergeBotCreationDefaults(
  orgDefaults: NewBotDefaults | undefined,
  deptDefaults: DepartmentBotDefaults | undefined,
): NewBotDefaults | undefined {
  if (!deptDefaults) return orgDefaults;
  const mergedProfile: BotDefaultsProfile = { ...orgDefaults?.profile };
  if (deptDefaults.modelSelection) mergedProfile.modelSelection = { ...deptDefaults.modelSelection };
  if (deptDefaults.approvalMode) mergedProfile.approvalMode = deptDefaults.approvalMode;
  if (deptDefaults.mcpServers !== undefined) mergedProfile.mcpServers = [...deptDefaults.mcpServers];
  if (deptDefaults.soul !== undefined) mergedProfile.soul = deptDefaults.soul;
  return {
    profile: mergedProfile,
    memory: orgDefaults?.memory ?? {},
    skills: orgDefaults?.skills ?? [],
    routines: orgDefaults?.routines ?? [],
  };
}
