import { chiefLevel } from "../chief-level.ts";
import { canManageSetup, canReach, departmentRefusal } from "../peer-roster.ts";
import { listStagedSkillWrites, type SkillListing } from "../skills.ts";
import type { BotRecord } from "../store.ts";

export interface InternalSkillsReadDeps {
  bot(id: string): BotRecord | null | undefined;
  connectorThread(botId: string, threadId: string): unknown;
  listBotSkills(bot: BotRecord, threadId: string, includeVm: boolean): SkillListing[];
  harnessListing(botId: string, skills: SkillListing[]): unknown;
  stagedSkillListing(staged: ReturnType<typeof listStagedSkillWrites>[number]): unknown;
}

export interface InternalSkillsAnswer {
  status: 200 | 403 | 404;
  body: unknown;
}

export function createInternalSkillsRead(deps: InternalSkillsReadDeps) {
  return (from: BotRecord, fromThreadId: string, forBotId: string | null): InternalSkillsAnswer => {
    if (!deps.connectorThread(from.id, fromThreadId)) {
      return { status: 403, body: { error: "source conversation does not belong to sender" } };
    }
    const targetId = String(forBotId ?? "").trim();
    let target = from;
    if (targetId && targetId !== from.id) {
      const wanted = deps.bot(targetId);
      // A read has no approval card, so it must not reach a bot shared with other people, and a linked place's bot is not
      // read here at all: both look like an id that does not exist.
      if (!wanted || wanted.hidden || wanted.home || !canReach(from, wanted)) return { status: 404, body: { error: "no bot with that id — call list_bots and copy the exact id from the result" } };
      if (!chiefLevel(from)) return { status: 403, body: { error: "only a Chief of Staff can list another bot's skills; leave out bot_id to list your own" } };
      if (!canManageSetup(from, wanted)) return { status: 403, body: { error: departmentRefusal(from, wanted) ?? "that bot is not in a department this Chief manages" } };
      target = wanted;
    }
    const other = target.id !== from.id;
    return {
      status: 200,
      body: {
        ...(other ? { bot: { id: target.id, name: target.name } } : {}),
        skills: other ? deps.listBotSkills(target, target.threadId, false) : deps.harnessListing(from.id, deps.listBotSkills(from, from.threadId, false)),
        ...(other ? {} : { staged: listStagedSkillWrites(from.id).map(deps.stagedSkillListing) }),
      },
    };
  };
}
