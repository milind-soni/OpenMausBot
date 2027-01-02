// The agents server on one turn of a conversation. Providers cache a prompt from its start, tool definitions first, so a
// tool that came or went between two turns of one conversation would re-bill the whole conversation at the uncached
// price: what the server lists comes from the conversation alone, and a turn that may not use a listed tool is told why
// when it calls it.
import { AGENTS_PROXY_ENV } from "./agents-bridge-switch.ts";
import { roleToolEnv } from "./chief-level.ts";
import { TOOLS_OFF_ENV } from "../shared/tool-groups.ts";
import type { TeammateSkillsMode } from "./config-switches.ts";

/** The facts of a conversation that decide its agents tools. A settings change may change them; a turn never does. */
export interface AgentsConversation {
  threadId: string;
  bot: NonNullable<Parameters<typeof roleToolEnv>[0]> & { id: string; computer?: string; memoryEnabled?: boolean; xResearch?: boolean; toolsOff?: readonly string[] };
  /** A room's thread: rooms refuse widgets, pages and a computer pick. */
  room: boolean;
  /** A room thread a meeting was held in: it lists the meeting's work tool, from its first turn to its last. */
  meeting?: boolean;
  /** The bot works on its team's cloud computer, so it has no computer of its own to pick. */
  teamComputer: boolean;
  /** Only bots or automation drive it (`botDrivenConversation`): no turn in it is a person's own message to pick a computer for. */
  botDriven?: boolean;
  /** The bot's custom approval policy is active for this conversation. */
  approvalPolicy?: boolean;
  /** The person asked for this work: no routine's run, outside event or guest drives it. Only then is a wish to hear of email pointed to watch_app. */
  personAsked?: boolean;
  /** `x`: a research credential is held (a treg key or a plan's); `research`: research works for it too; `appHosting`:
   * the plan's included app hosting reaches this server; `inlinePages`: a new page sits in this conversation's reply;
   * `teammateSkills`: the server's setting, "off" leaving the Chief's teammates action out. */
  host: { skillAuthoring: boolean; /** This bot can move to another place by itself; "offer", it can't, and its tool only offers a My Cloud. */ moveAsk?: boolean | "offer"; skillBurger?: boolean; sharedComputers: boolean; cloudHome: boolean; team: boolean; voiceNotes: boolean; speech?: boolean; x: boolean; research: boolean; imageGeneration: boolean; videoGeneration?: boolean; hindsight?: boolean; callPhone?: boolean; appWatch?: boolean; meetings?: boolean; appHosting?: boolean; inlinePages?: boolean; localVm: boolean; board?: boolean; teammateSkills?: TeammateSkillsMode };
}

/** What one turn may do. Its bearer carries this to the harness, which checks it on every call. */
export interface AgentsTurn {
  generation: string;
  depth: number;
  /** In a room only the first answer to a person's message, and each bot that answer @mentions, may list or write skills. */
  skillAuthoring: boolean;
  roomHandoffId?: string;
  deliversSavedFiles?: boolean;
}

const flag = (on: boolean) => (on ? "1" : "0");

export function agentsServerEnv(conversation: AgentsConversation, turn: AgentsTurn, bearer: (turn: AgentsTurn) => string, harnessUrl: string): Record<string, string> {
  const { bot, host } = conversation;
  return {
    ...AGENTS_PROXY_ENV,
    OMB_HARNESS_URL: harnessUrl,
    OMB_BOT_ID: bot.id,
    OMB_THREAD_ID: conversation.threadId,
    OMB_COMMS_TOKEN: bearer(turn),
    OMB_SKILL_AUTHORING_ENABLED: flag(host.skillAuthoring),
    OMB_SKILL_BURGER: flag(host.skillBurger !== false),
    OMB_MEMORY_ENABLED: flag(bot.memoryEnabled !== false),
    OMB_SHARED_COMPUTERS_ENABLED: flag(host.sharedComputers),
    OMB_CLOUD_HOME: flag(host.cloudHome), OMB_TEAM_PEOPLE: flag(host.team), OMB_TEAM_BOARD: flag(host.board === true), OMB_ROOM: flag(conversation.room), OMB_ROOM_MEETING: flag(conversation.meeting === true && conversation.room),
    OMB_VOICE_NOTES: flag(host.voiceNotes),
    OMB_SPEECH: flag(host.speech === true),
    OMB_X_RESEARCH: flag(host.x && bot.xResearch !== false),
    OMB_RESEARCH: flag(host.x && host.research && bot.xResearch !== false),
    ...roleToolEnv(bot),
    OMB_TEAMMATE_SKILLS: flag(host.teammateSkills !== "off"),
    OMB_IMAGE_GENERATION: flag(host.imageGeneration),
    OMB_VIDEO_GENERATION: flag(host.videoGeneration === true),
    // The host decides from the bot's own memory switch: `bot.memoryEnabled` here may be false only because Hindsight replaces the built-in memory.
    OMB_HINDSIGHT: flag(host.hindsight === true),
    OMB_MEETINGS: flag(host.meetings === true && !conversation.room),
    OMB_CALL_PHONE: flag(host.callPhone === true && !conversation.room),
    OMB_APP_WATCH: flag(host.appWatch === true && !conversation.room), OMB_WATCH_CUE: flag(host.appWatch === true && !conversation.room && conversation.personAsked === true),
    OMB_APP_HOSTING: flag(host.appHosting === true),
    OMB_INLINE_PAGES: flag(host.inlinePages === true),
    OMB_COMPUTER_SELECTION: flag(!conversation.room && bot.computer !== "off" && !conversation.teamComputer && !conversation.botDriven),
    OMB_MOVE_ASK: !host.moveAsk || conversation.room || conversation.botDriven ? "0" : host.moveAsk === "offer" ? "offer" : "1",
    OMB_LOCAL_VM: flag(host.localVm),
    ...(conversation.approvalPolicy ? { OMB_TOOL_APPROVAL: "1" } : {}),
    [TOOLS_OFF_ENV]: (bot.toolsOff ?? []).join(","),
  };
}

/** A conversation a bot opened, the Bot API's, or a routine's run: a fact of the conversation, so its tool list stays the same turn to turn. */
export function botDrivenConversation(task: { openedBy?: unknown; botApi?: boolean; routineRunId?: string } | undefined): boolean {
  return Boolean(task && (task.openedBy || task.botApi || task.routineRunId));
}

/** What started a direct turn, in the words a refusal uses. */
export type TurnKind = "person" | "routine" | "webhook" | "api" | "handoff" | "continuation";

export function directTurnKind(turn: {
  automationSource?: string; commsDepth?: number; coordination?: unknown; peerAsk?: unknown;
  cardContinuation?: boolean; computerSelectionContinuation?: boolean; unattended?: boolean; compactOnly?: boolean;
}): TurnKind {
  if (turn.automationSource === "webhook") return "webhook";
  if (turn.automationSource === "api") return "api";
  if (turn.automationSource !== undefined) return "routine";
  if (turn.commsDepth || turn.coordination || turn.peerAsk) return "handoff";
  if (turn.cardContinuation || turn.computerSelectionContinuation || turn.unattended || turn.compactOnly) return "continuation";
  return "person";
}

const THIS_TURN: Record<Exclude<TurnKind, "person">, string> = {
  routine: "This turn is a routine run",
  webhook: "This turn was started by a webhook",
  api: "This turn came in through the Bot API",
  handoff: "This turn is a teammate's hand-off",
  continuation: "This turn continues earlier work",
};

export const COMPUTER_OFF_REFUSAL = "This bot's Works on setting is Off, so it has no computer to pick. Work without one, or ask the person to choose a place in this bot's settings.";

/** select_computer on a turn that may not pick, `kind` being what started it. */
export function computerPickRefusal(kind: TurnKind | undefined): string {
  if (kind === undefined || kind === "person") return "Picking a computer works only once per request, on a person's own message. Carry on with the computer already in use.";
  return `Picking a computer works only on a person's own message. ${THIS_TURN[kind]}, so carry on with the computer already in use.`;
}

/** skills_list or skill_manage on a room turn that is neither the first answer to a person's message nor a bot it @mentioned. */
export function roomSkillsRefusal(handoff: boolean): string {
  return `In a room, only the first bot answering a person's message, and a bot it @mentions in that answer, can list or write skills. ${handoff ? THIS_TURN.handoff : "This turn is a follow-up"}, so carry on without changing skills.`;
}

/** Who may still list and write skills on one person's message in a room: the first bot answering it (hop 0), once, and each
 * bot that answer @mentions, once each, on its first turn however the chain reaches it. A bot only a later answer mentions never may. */
export interface RoomSkillsClaim {
  claimed: boolean;
  mentioned?: Set<string>;
}

export function roomTurnMayWriteSkills(claim: RoomSkillsClaim, hop: number, botId: string): boolean {
  return hop === 0 ? !claim.claimed : claim.mentioned?.has(botId) === true;
}

/** What one room turn may do with skills: `writes` its own (it may, and its engine can), `hands` a share to each bot it
 * @mentions (the first answer to a person's message, even when its own engine can't write skills), and `claims` its turn: it takes the claim once
 * set up, and gives it back if it never ran, whenever it writes or hands, so no later first answer can hand shares again. */
export function roomSkillsTurn(claim: RoomSkillsClaim, hop: number, botId: string, { allowed, canWrite, personStarted }: { allowed: boolean; canWrite: boolean; personStarted: boolean }): { writes: boolean; hands: boolean; claims: boolean } {
  const may = allowed && roomTurnMayWriteSkills(claim, hop, botId);
  const writes = may && canWrite, hands = may && hop === 0 && personStarted;
  return { writes, hands, claims: writes || hands };
}

/** The first answer, holding the claim, @mentions `botIds`: each may change its own skills once on this message. Returns what
 * withdraws the shares still unused, for when that answer's mentions are done, so no later answer's mention can use them. */
export function handRoomSkills(claim: RoomSkillsClaim, botIds: readonly string[]): () => void {
  for (const botId of botIds) (claim.mentioned ??= new Set()).add(botId);
  return () => { for (const botId of botIds) claim.mentioned?.delete(botId); };
}

/** A turn that may write skills takes its share once its setup succeeded (`taken`), or gives it back when it never ran. */
export function takeRoomSkills(claim: RoomSkillsClaim, hop: number, botId: string, taken: boolean): void {
  if (hop === 0) claim.claimed = taken;
  else if (taken) claim.mentioned?.delete(botId);
  else handRoomSkills(claim, [botId]);
}
