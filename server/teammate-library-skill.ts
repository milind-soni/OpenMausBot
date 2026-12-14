// A Chief of Staff's teammates action (host/teammate-skills-host.ts) also switches approved Skills Library skills for a
// teammate. The Chief's choice is kept apart from the person's (skill-library.ts, libraryChiefChoices), so the person's
// own assignment or opt-out in the bot's Skills settings always wins, and turning a choice back undoes it exactly.
import { WORKFLOW_TAG } from "../shared/skill-burger/format.ts";
import { DATA_DIR } from "./config.ts";
import { LEARN_SOURCE_PREFIX } from "./skill-learn.ts";
import { libraryGrantFor, librarySkillOptOuts, listLibrarySkills, readLibrarySkillFile, setLibraryChiefChoice, skillsLibraryRoot } from "./skill-library.ts";
import type { SwitchableSkill } from "./skill-switch.ts";
import { listSkills } from "./skills.ts";
import type { BotRecord } from "./store.ts";

/** `name` on `bot` as a Chief may switch it. `current` is the skill as the bot's own switch sees it, kept when the name is
 * not an approved library skill: a bot's own, imported, learned or engine skill, a saved workflow, or one on a stand-in. A library skill the
 * person assigned or took off this bot comes back fixed, which only the person changes. */
export function teammateLibrarySkill(bot: BotRecord, name: string, current: SwitchableSkill | undefined, dataDir: string = DATA_DIR): SwitchableSkill | undefined {
  if ((current && current.kind !== "fixed") || bot.home || listSkills(bot.id).some((skill) => skill.name === name)) return current;
  const root = skillsLibraryRoot(dataDir);
  const entry = listLibrarySkills(root).find((skill) => skill.name === name);
  if (!entry || entry.source.startsWith(LEARN_SOURCE_PREFIX) || entry.tags.includes(WORKFLOW_TAG)) return current;
  const has = libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir })(entry) !== null;
  // A fixed skill of this name that the library does not give the bot is the engine's or this computer's, not this one.
  if (current && !has) return current;
  const text = readLibrarySkillFile(name, root);
  if (!entry.enabled || text === null) return current;
  const shared = { enabled: has, source: entry.source, description: entry.description };
  if (bot.assignedSkills?.includes(name) || librarySkillOptOuts(bot.id, dataDir).has(name)) return { kind: "fixed", text: null, ...shared };
  return { kind: "library", text, ...shared };
}

export function turnTeammateLibrarySkill(bot: BotRecord, name: string, on: boolean, dataDir: string = DATA_DIR): { name: string; enabled: boolean } {
  setLibraryChiefChoice(bot, name, on, dataDir);
  return { name, enabled: on };
}
