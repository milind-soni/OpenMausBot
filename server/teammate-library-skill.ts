// A Chief of Staff's teammates action (host/teammate-skills-host.ts) also switches approved Skills Library skills for a
// teammate, whether the person assigned or opted out of them or the bot gets them from its department or every bot. The
// Chief's choice is kept apart from the person's (library-chief-choices.ts), so a later change by the person wins, and
// turning a Chief choice back undoes it exactly.
import { WORKFLOW_TAG } from "../shared/skill-burger/format.ts";
import { DATA_DIR } from "./config.ts";
import { LEARN_SOURCE_PREFIX } from "./skill-learn.ts";
import { libraryGrantFor, librarySkillOptOuts, listLibrarySkills, readLibrarySkillFile, setLibraryChiefChoice, skillsLibraryRoot } from "./skill-library.ts";
import type { SwitchableSkill } from "./skill-switch.ts";
import { listSkills } from "./skills.ts";
import type { BotRecord } from "./store.ts";

/** `name` on `bot` as a Chief may switch it. `current` is the skill as the bot's own switch sees it, kept when the name is
 * not an approved library skill. Learned skills require an explicit assignment to this teammate. */
export function teammateLibrarySkill(bot: BotRecord, name: string, current: SwitchableSkill | undefined, dataDir: string = DATA_DIR): SwitchableSkill | undefined {
  if ((current && current.kind !== "fixed") || bot.home || listSkills(bot.id).some((skill) => skill.name === name)) return current;
  const root = skillsLibraryRoot(dataDir);
  const entry = listLibrarySkills(root).find((skill) => skill.name === name);
  if (!entry || entry.tags.includes(WORKFLOW_TAG)) return current;
  const assigned = bot.assignedSkills?.includes(name);
  if (entry.source.startsWith(LEARN_SOURCE_PREFIX) && !assigned) return current;
  const has = libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir })(entry) !== null;
  // A fixed skill of this name that the library does not give the bot is the engine's or this computer's, not this one.
  if (current && !has) return current;
  const text = readLibrarySkillFile(name, root);
  if (!entry.enabled || text === null) return current;
  const ownChoice = assigned ? "on" as const : librarySkillOptOuts(bot.id, dataDir).has(name) ? "off" as const : undefined;
  return { kind: "library", enabled: has, text, source: entry.source, description: entry.description, ...(ownChoice && { ownChoice }) };
}

export function turnTeammateLibrarySkill(bot: BotRecord, name: string, on: boolean, dataDir: string = DATA_DIR): { name: string; enabled: boolean } {
  setLibraryChiefChoice(bot, name, on, dataDir);
  return { name, enabled: on };
}
