// What a Chief of Staff chose about library skills for one teammate, kept apart from the person's own choices.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { isSkillName } from "../shared/skill-md.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";

/** true or false: on or off where the person chose nothing for this bot; the person's own choice wins over it.
 * "on" or "off": over the person's opt-out or assignment, until the person changes the skill on this bot. */
export type ChiefChoice = boolean | "on" | "off";

/** The Chief gave the bot this skill, whatever the person chose before. */
export const chiefTurnsOn = (choice: ChiefChoice | undefined): boolean => choice === true || choice === "on";

const choicesSchema = z.record(z.string(), z.union([z.boolean(), z.enum(["on", "off"])]));

const choicesPath = (botId: string, dataDir: string): string | null =>
  /^[\w-]+$/.test(botId) ? join(dataDir, "skill-state", botId, "library-chief.json") : null;

export function libraryChiefChoices(botId: string, dataDir: string = DATA_DIR): ReadonlyMap<string, ChiefChoice> {
  const path = choicesPath(botId, dataDir);
  if (!path) return new Map();
  try {
    const parsed = choicesSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return new Map(Object.entries(parsed.data).filter(([name]) => isSkillName(name)));
  } catch {}
  return new Map();
}

function save(botId: string, dataDir: string, choices: ReadonlyMap<string, ChiefChoice>): void {
  const path = choicesPath(botId, dataDir);
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${JSON.stringify(Object.fromEntries([...choices].sort()), null, 2)}\n`, { mode: 0o600 });
}

/** Keeps the Chief's choice for one skill, or drops it when `choice` is null. */
export function saveLibraryChiefChoice(botId: string, name: string, choice: ChiefChoice | null, dataDir: string = DATA_DIR): void {
  if (!isSkillName(name)) return;
  const choices = new Map(libraryChiefChoices(botId, dataDir));
  if (choice === null) choices.delete(name);
  else choices.set(name, choice);
  save(botId, dataDir, choices);
}

/** The skills in one of two assignment lists only. */
export const assignmentsChanged = (before: readonly string[] | undefined, after: readonly string[]): string[] =>
  [...(before ?? []).filter((name) => !after.includes(name)), ...after.filter((name) => !before?.includes(name))];

/** The person changed these skills on this bot: what a Chief put over their earlier choice ends. */
export function endChiefOverrides(botId: string, names: Iterable<string>, dataDir: string = DATA_DIR): void {
  const choices = new Map(libraryChiefChoices(botId, dataDir));
  const ended = [...names].filter((name) => typeof choices.get(name) === "string" && choices.delete(name));
  if (ended.length) save(botId, dataDir, choices);
}
