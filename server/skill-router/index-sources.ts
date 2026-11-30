import { libraryDescriptionsAt } from "../skill-library.ts";
import { readManifest, resolveBotSkills } from "../skills.ts";

import type { SkillIndexSource } from "./types.ts";

/** The enabled skills a router indexes: the same name and description the full index shows. */
export function skillIndexSources(botId: string, assignedLibrary?: readonly string[], startedAt?: number): SkillIndexSource[] {
  const manifest = readManifest(botId);
  const describe = libraryDescriptionsAt(startedAt);
  return resolveBotSkills(botId, assignedLibrary)
    .filter((skill) => skill.enabled)
    .map((skill) => ({
      name: skill.name,
      description: manifest[skill.name] ? skill.description : describe(skill.name, skill.description),
    }));
}
