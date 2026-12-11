import { createHash } from "node:crypto";

import { defaultBotPerson } from "../../shared/default-bot.ts";
import { isSkillName } from "../../shared/skill-md.ts";
import type { BotVisibility } from "../../shared/wire.ts";
import { audienceWithin } from "../bot-visibility.ts";
import { audienceOf } from "../department-access.ts";
import { readDepartmentSkills } from "../department-skills.ts";
import { LEARN_SOURCE_PREFIX } from "../skill-learn.ts";
import {
  libraryEntryIntact,
  libraryGrantFor,
  librarySkillOptOuts,
  readLibrarySkillFile,
  readLibrarySkillOptOutsStrict,
  readSkillLibraryIndex,
  setLibrarySkillOptOut,
  skillsLibraryRoot,
  type SkillLibraryEntry,
} from "../skill-library.ts";
import type { SwitchableSkill } from "../skill-switch.ts";
import { listSkills } from "../skills.ts";
import type { BotRecord } from "../store.ts";

export interface LibrarySkillState {
  assigned: boolean;
  optedOut: boolean;
}

export interface LibraryAppliedResult {
  prior: LibrarySkillState;
  after: LibrarySkillState;
  priorAudience?: BotVisibility;
}

export type LibraryWriteResult = LibraryAppliedResult | { error: string; dirty?: boolean };
export type TeammateLibraryCheck = { kind: "library"; contentSha256: string } | { error: string };
export type PatchBotAssigned = (id: string, patch: { assignedSkills: string[] }) => unknown;

export function libraryContentDigest(text: string, filesSha256?: string): string {
  return createHash("sha256").update(`library\0${text}\0${filesSha256 ?? ""}`).digest("hex");
}

function ownBotSkill(botId: string, name: string): boolean {
  return listSkills(botId).some((skill) => skill.name === name);
}

function eligibleLearnedHolders(
  bots: readonly BotRecord[],
  name: string,
  entry: SkillLibraryEntry,
  dataDir: string,
  departments: ReturnType<typeof readDepartmentSkills>,
): BotRecord[] {
  return bots.filter((bot) =>
    !defaultBotPerson(bot)
    && !bot.hidden
    && !bot.home
    && !ownBotSkill(bot.id, name)
    && libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir, departments })(entry) !== null,
  );
}

/** True when `name` on `bot` resolves to a Skills Library entry rather than a private, org, imported, or unshadowed native/project skill. */
export function isTeammateLibraryTarget(
  bot: BotRecord,
  name: string,
  current: SwitchableSkill | undefined,
  dataDir: string,
): boolean {
  if (bot.home || !isSkillName(name) || ownBotSkill(bot.id, name) || current?.kind === "imported") return false;
  const entry = readSkillLibraryIndex(skillsLibraryRoot(dataDir))[name];
  if (!entry) return false;
  const grant = libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir })(entry);
  return grant !== null || current?.kind !== "fixed";
}

function learnedSkillAudienceProblem(args: {
  from: BotRecord;
  target: BotRecord;
  name: string;
  action: "enable" | "disable";
  entry: SkillLibraryEntry;
  dataDir: string;
  departments: ReturnType<typeof readDepartmentSkills>;
  bots: readonly BotRecord[];
}): string | null {
  const { from, target, name, action, entry, dataDir, departments, bots } = args;
  if (!entry.source.startsWith(LEARN_SOURCE_PREFIX) || entry.everyBot) {
    return null;
  }
  const holders = eligibleLearnedHolders(bots, name, entry, dataDir, departments);
  // Security: never reveal or propagate a learned skill whose non-personal active holders are all narrower than the Chief or target.
  if (!holders.some((holder) => audienceWithin(audienceOf(from), audienceOf(holder)))) {
    return `no skill named "${name}"; copy the exact name from skills_list`;
  }
  if (action === "enable"
    && !departments.forSection(target.section).has(name)
    && !holders.some((holder) => audienceWithin(audienceOf(target), audienceOf(holder)))) {
    return `skill "${name}" was learned for a narrower audience than ${target.name}; only the person can assign it, in Settings`;
  }
  return null;
}

export function checkTeammateLibrarySkill(args: {
  from: BotRecord;
  target: BotRecord;
  name: string;
  action: "enable" | "disable";
  dataDir: string;
  bots: readonly BotRecord[];
}): TeammateLibraryCheck {
  const root = skillsLibraryRoot(args.dataDir);
  const entry = readSkillLibraryIndex(root)[args.name];
  if (!entry) return { error: `no skill named "${args.name}"; copy the exact name from skills_list` };
  const departments = readDepartmentSkills(root);
  const audienceError = learnedSkillAudienceProblem({ ...args, entry, departments });
  if (audienceError) return { error: audienceError };
  if (entry.reviewState !== "approved") {
    return args.action === "disable"
      ? { error: `skill "${args.name}" is already off` }
      : { error: `skill "${args.name}" is disabled in the skills library; only the person can review and turn it on, in Settings` };
  }
  const text = readLibrarySkillFile(args.name, root);
  if (text === null || !libraryEntryIntact(entry, root)) {
    return { error: `skill "${args.name}" changed outside OpenMausBot and can't be shown for review; the person can fix it in the bot's Skills settings` };
  }
  const hasGrant = libraryGrantFor(args.target, args.target.assignedSkills ?? [], { dataDir: args.dataDir, departments })(entry) !== null;
  if (args.action === "enable" && hasGrant) return { error: `skill "${args.name}" is already on` };
  if (args.action === "disable" && !hasGrant) return { error: `skill "${args.name}" is already off` };
  return { kind: "library", contentSha256: libraryContentDigest(text, entry.filesSha256) };
}

function saveErrorText(error: unknown, fallback = "could not save the change"): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code ? `${fallback} (${code})` : fallback;
}

function writeLibraryState(
  bot: BotRecord,
  name: string,
  target: LibrarySkillState,
  dataDir: string,
  patchBot: PatchBotAssigned,
  priorAudience?: BotVisibility,
): LibraryWriteResult {
  const hadAssignedProp = Object.hasOwn(bot, "assignedSkills");
  const prevAssigned = bot.assignedSkills ? [...bot.assignedSkills] : [];
  const prevSnapshot = bot.assignedSkills ? [...bot.assignedSkills] : undefined;
  const restoreInMemory = () => {
    if (hadAssignedProp) bot.assignedSkills = prevSnapshot;
    else delete bot.assignedSkills;
  };
  let currentOptOuts: Set<string>;
  try {
    currentOptOuts = readLibrarySkillOptOutsStrict(bot.id, dataDir);
  } catch (error) {
    return { error: saveErrorText(error) };
  }
  const prior: LibrarySkillState = {
    assigned: prevAssigned.includes(name),
    optedOut: currentOptOuts.has(name),
  };
  const needOptOut = prior.optedOut !== target.optedOut;
  const needAssign = prior.assigned !== target.assigned;
  if (needOptOut) {
    try {
      setLibrarySkillOptOut(bot.id, name, target.optedOut, dataDir, { strict: true });
    } catch (error) {
      return { error: saveErrorText(error) };
    }
  }
  if (needAssign) {
    const nextAssigned = target.assigned
      ? [...new Set([...prevAssigned, name])].sort()
      : prevAssigned.filter((skill) => skill !== name);
    let patched: unknown;
    let saveFailure: string | undefined;
    try {
      patched = patchBot(bot.id, { assignedSkills: nextAssigned });
    } catch (error) {
      restoreInMemory();
      saveFailure = saveErrorText(error);
    }
    if (!saveFailure && patched === null) {
      restoreInMemory();
      saveFailure = "that bot no longer exists";
    }
    if (saveFailure) {
      if (needOptOut) {
        try {
          setLibrarySkillOptOut(bot.id, name, prior.optedOut, dataDir, { strict: true });
        } catch (rollbackError) {
          return { error: `${saveFailure}; ${saveErrorText(rollbackError, "opt-out file could not be restored")}`, dirty: true };
        }
      }
      return { error: saveFailure };
    }
  }
  return { prior, after: target, ...(priorAudience !== undefined ? { priorAudience } : {}) };
}

export function applyTeammateLibrarySkill(
  bot: BotRecord,
  name: string,
  on: boolean,
  dataDir: string,
  patchBot: PatchBotAssigned,
): LibraryWriteResult {
  const root = skillsLibraryRoot(dataDir);
  const entry = readSkillLibraryIndex(root)[name];
  if (!entry || entry.reviewState !== "approved" || !libraryEntryIntact(entry, root)) {
    return { error: `skill "${name}" is no longer available in the skills library` };
  }
  const assigned = Boolean(bot.assignedSkills?.includes(name));
  const inherited = entry.everyBot === true || readDepartmentSkills(root).forSection(bot.section).has(name);
  let optedOut: boolean;
  try {
    optedOut = readLibrarySkillOptOutsStrict(bot.id, dataDir).has(name);
  } catch (error) {
    return { error: saveErrorText(error) };
  }
  const after: LibrarySkillState = on
    ? { assigned: assigned || !inherited, optedOut: false }
    : { assigned: false, optedOut: optedOut || inherited };
  const priorAudience = !on && entry.source.startsWith(LEARN_SOURCE_PREFIX) ? audienceOf(bot) : undefined;
  return writeLibraryState(bot, name, after, dataDir, patchBot, priorAudience);
}

export function restoreTeammateLibrarySkill(
  bot: BotRecord,
  name: string,
  target: LibrarySkillState,
  dataDir: string,
  patchBot: PatchBotAssigned,
): LibraryWriteResult {
  return writeLibraryState(bot, name, target, dataDir, patchBot);
}

export function libraryChangeMoved(args: {
  from: BotRecord | undefined;
  bot: BotRecord;
  name: string;
  action: "enable" | "disable";
  expectedSha256: string;
  expectedPrior: LibrarySkillState;
  expectedAfter: LibrarySkillState | undefined;
  priorAudience?: BotVisibility;
  dataDir: string;
  bots: readonly BotRecord[];
}): boolean {
  const { from, bot, name, action, expectedSha256, expectedPrior, expectedAfter, priorAudience, dataDir, bots } = args;
  if (bot.home || ownBotSkill(bot.id, name)) return true;
  const root = skillsLibraryRoot(dataDir);
  const entry = readSkillLibraryIndex(root)[name];
  const text = readLibrarySkillFile(name, root);
  if (!entry || entry.reviewState !== "approved" || text === null || !libraryEntryIntact(entry, root)) return true;
  if (libraryContentDigest(text, entry.filesSha256) !== expectedSha256) return true;
  const departments = readDepartmentSkills(root);
  if ((libraryGrantFor(bot, bot.assignedSkills ?? [], { dataDir, departments })(entry) !== null) !== (action === "enable")) return true;
  if (expectedAfter && (Boolean(bot.assignedSkills?.includes(name)) !== expectedAfter.assigned
    || librarySkillOptOuts(bot.id, dataDir).has(name) !== expectedAfter.optedOut)) {
    return true;
  }
  // Reject Undo if global or department inheritance changed so restoring prior flags would not restore the pre-apply on/off state.
  const inheritedNow = entry.everyBot === true || departments.forSection(bot.section).has(name);
  const restoredEnabled = expectedPrior.assigned || (!expectedPrior.optedOut && inheritedNow);
  if (restoredEnabled !== (action === "disable")) return true;
  if (action === "disable" && entry.source.startsWith(LEARN_SOURCE_PREFIX) && !entry.everyBot) {
    if (!from) return true;
    const holders = eligibleLearnedHolders(bots, name, entry, dataDir, departments);
    const deptApplies = departments.forSection(bot.section).has(name);
    const holderCoversFrom = holders.some((holder) => audienceWithin(audienceOf(from), audienceOf(holder)));
    const priorCoversFrom = priorAudience !== undefined
      && audienceWithin(audienceOf(from), priorAudience)
      && audienceWithin(audienceOf(from), audienceOf(bot));
    if (!holderCoversFrom && !((holders.length === 0 || deptApplies) && priorCoversFrom)) {
      return true;
    }
    const targetCovered = deptApplies
      || holders.some((holder) => audienceWithin(audienceOf(bot), audienceOf(holder)))
      || (holders.length === 0 && priorAudience !== undefined && audienceWithin(audienceOf(bot), priorAudience));
    return !targetCovered;
  }
  return false;
}
