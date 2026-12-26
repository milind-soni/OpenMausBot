// Skills-library skills as Skill Finder items: read-only, scoped to the bots, departments and every-bot grant that give them.
import { normalizeSkillScope, skillInScopeForBot, type WorkspaceSkillItem } from "../shared/workspace-skills.ts";
import { readDepartmentSkills } from "./department-skills.ts";
import { chiefTurnsOn, libraryChiefChoices } from "./library-chief-choices.ts";
import { libraryGrantFor, librarySkillDirectory, listLibrarySkills, skillsLibraryRoot } from "./skill-library.ts";
import type { WorkspaceBotSummary } from "./workspace-skills.ts";

export function librarySnapshotItems(
  bots: readonly WorkspaceBotSummary[],
  dataDir: string,
  usage: Record<string, { uses: number; lastUsedAt?: number }>,
): WorkspaceSkillItem[] {
  const root = skillsLibraryRoot(dataDir);
  const listings = listLibrarySkills(root);
  if (!listings.length) return [];

  const departments = readDepartmentSkills(root);
  const visibleBots = bots.filter((bot) => !bot.hidden);
  const grants = visibleBots.map((bot) => ({
    bot,
    grant: libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir, departments }),
    chief: libraryChiefChoices(bot.id, dataDir),
  }));

  return listings.map((entry) => {
    const assignedBots = grants
      .filter(({ bot, chief }) => bot.assignedSkills?.includes(entry.name) || chiefTurnsOn(chief.get(entry.name)))
      .map(({ bot }) => bot.id);
    const scope = normalizeSkillScope({
      allBots: entry.everyBot,
      departments: departments.withSkill(entry.name),
      bots: assignedBots,
    });
    const botOff = grants
      .filter(({ bot, grant }) => skillInScopeForBot(scope, bot) && grant(entry) === null)
      .map(({ bot }) => bot.id)
      .sort();
    const stat = usage[entry.name];
    return {
      id: `library:${entry.name}`,
      name: entry.name,
      description: entry.description,
      origin: "library",
      source: entry.source,
      sourceKind: entry.github ? "github" : "local",
      enabled: entry.enabled,
      scope,
      botOff,
      editable: false,
      readOnly: true,
      warnings: entry.warnings,
      files: entry.files?.length ? ["SKILL.md", ...entry.files] : ["SKILL.md"],
      diskPath: librarySkillDirectory(root, entry.name),
      importedAt: entry.importedAt,
      ...(stat ? { usageCount: stat.uses, lastUsedAt: stat.lastUsedAt } : {}),
    };
  });
}
