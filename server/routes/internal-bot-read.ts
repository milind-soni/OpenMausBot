// What a bot reads about another bot, in any department, when the person asks: its automations, standing instructions
// and memory. Read-only, and only on a turn the person's own message started.
import { defaultBotPerson } from "../../shared/default-bot.ts";
import { audienceWithin, type Viewer } from "../bot-visibility.ts";
import { audienceOf } from "../department-access.ts";
import { unknownBot } from "../host/personal-reach.ts";
import { MEMORY_INDEX, readMemoryDoc } from "../memory-store.ts";
import { clip, peerName } from "../peer-roster.ts";
import { redactSecretsInText } from "../redact.ts";
import { routineBots } from "../routine-lanes.ts";
import type { Routine } from "../routines.ts";
import type { BotRecord } from "../store.ts";
import { agentRoutine } from "../trigger-tools.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotReadPersonTurnInput {
  roomHandoffId?: string;
  handoffNode?: { parentId?: string };
  originKind: string;
  generation: string;
  room: boolean;
  roomPersonStarted: boolean;
  directRequest?: {
    generations: ReadonlySet<string>;
    stopped?: boolean;
    origin?: { kind: string };
    personLine?: true;
    kind?: string;
  };
}

export function botReadPersonTurn(input: BotReadPersonTurnInput): boolean {
  if (input.roomHandoffId) {
    return Boolean(input.handoffNode && !input.handoffNode.parentId) && (input.originKind === "user" || input.roomPersonStarted);
  }
  if (input.room) return input.roomPersonStarted;
  const request = input.directRequest;
  if (!request || request.stopped || !request.generations.has(input.generation)) return false;
  if (request.origin?.kind !== "user") return false;
  return request.kind === "person" || (request.kind === "continuation" && Boolean(request.personLine));
}

export function botReadViewer(team: boolean, person: string | null, people: readonly { email: string; role: string }[], key: (email: string) => string): Viewer {
  if (!team) return { kind: "all" };
  const behind = person ? people.find((one) => key(one.email) === person) : undefined;
  if (!behind) return { kind: "member" };
  return behind.role === "owner" || behind.role === "admin" ? { kind: "all", email: behind.email } : { kind: "member", email: behind.email };
}

export interface InternalBotReadDeps {
  /** The calling bot as stored now. */
  bot(): BotRecord | null;
  requireActive(): void;
  bots(): readonly BotRecord[];
  routines(): readonly Routine[];
  /** The person's own message started this turn. */
  personTurn(): boolean;
  /** A guest drives this conversation. */
  guestDriven(): boolean;
  /** A bot this turn's person may never be told of, whatever its id. */
  hides(from: BotRecord, target: BotRecord): boolean;
  /** Whether this address administers the team, as team-people.ts records their role. */
  admin?(email: string): boolean;
  /** A conversation this turn may read. */
  threadReadable(threadId: string): boolean;
  /** The routine list's own rule for the person behind this turn: whose routine it is, and whether they see the bot or room it runs for. */
  routineVisible(routine: Routine): boolean;
  /** What this conversation reads of the bot's memory: its own layer for this conversation and the team's. */
  memory?(botId: string): string;
}

const NOT_THE_PERSON = "Only the person's own request, asked in their own conversation, can read another bot. Tell them to ask again from their own chat.";
/** Long enough for a persona or a memory index; past it the model is told the rest was left out. */
const TEXT_MAX = 4_000;

/** Free text about a bot as the answer carries it: its secrets masked before it is flattened and clipped. */
const meta = (text: string, botId: string, max: number): string => clip(redactSecretsInText(text, botId), max);
const named = (bot: BotRecord): string => peerName(redactSecretsInText(bot.name, bot.id));
const department = (bot: BotRecord): string => meta(bot.section?.trim() || "General", bot.id, 60);

function shown(text: string, botId: string): string {
  const safe = redactSecretsInText(text, botId);
  return safe.length > TEXT_MAX ? `${safe.slice(0, TEXT_MAX)}\n[… ${safe.length - TEXT_MAX} more characters were left out]` : safe;
}

/** Only dispatch inside the internal capability gate. */
export function createInternalBotReadRoutes(deps: InternalBotReadDeps): RouteHandler {
  const memory = deps.memory ?? ((botId: string) => readMemoryDoc(botId, MEMORY_INDEX).text);

  /**
   * Security invariant: the answer is read by everyone who can see the asking bot, so a target is read only when all of
   * them can see it too, it is not archived, and the person behind this turn is never told of a bot they cannot see.
   * A person's own MausBot exists for that person alone, so only that person's bot reaches it, whatever its sharing
   * says (bot-visibility.ts someoneElsesOwn) and whatever role they hold.
   * A refusal names the id the caller asked about and says why, and never carries any of the bot's content.
   */
  function refusal(from: BotRecord, target: BotRecord): string | null {
    if (from.id === target.id) return null;
    const mine = defaultBotPerson(from);
    const theirs = defaultBotPerson(target);
    if (theirs && mine !== theirs) return unknownBot(target.id);
    if (deps.hides(from, target)) return unknownBot(target.id);
    if (target.hidden) return `Bot ${target.id} is archived, so nothing about it was read.`;
    // An administrator's own MausBot is read by that administrator alone, who sees what admins see.
    if (!audienceWithin(deps.admin?.(mine) ? "admins" : audienceOf(from), audienceOf(target))) {
      return `Bot ${target.id} is shared with different people from ${named(from)}, so nothing about it was read.`;
    }
    return null;
  }

  function routinesOf(bot: BotRecord, withInstructions: boolean) {
    return deps.routines()
      // A room's own automation reports into that room, whose readers this route does not know.
      .filter((routine) => routineBots(routine).includes(bot.id) && !routine.groupId)
      .filter((routine) => [routine.sourceThreadId, routine.resultsThreadId].every((id) => typeof id !== "string" || !id || deps.threadReadable(id)))
      .filter((routine) => deps.routineVisible(routine))
      // Security invariant: a routine that is another person's own, or that runs for a bot they cannot see, never reaches this person.
      .map((routine) => {
        // A routine several bots run holds any of their secrets, so its text is masked against every saved value.
        const row = agentRoutine(routine, undefined, routineBots(routine).length > 1 ? undefined : bot.id);
        if (withInstructions) return row;
        const { instructions: _instructions, instructionsTruncated: _truncated, instructionsRedacted: _redacted, ...withoutInstructions } = row;
        return withoutInstructions;
      });
  }

  return async ({ res, url, path, method, json }) => {
    if (method !== "GET" || (path !== "/api/internal/bot-read" && path !== "/api/internal/all-routines")) return PASS;
    const from = deps.bot();
    if (!from || !deps.personTurn() || deps.guestDriven()) return json(res, 403, { error: NOT_THE_PERSON });
    if (path === "/api/internal/bot-read") {
      const asked = url.searchParams.get("bot_id")?.trim() ?? "";
      const target = deps.bots().find((bot) => bot.id === asked);
      if (!target) return json(res, 200, { refused: unknownBot(asked) });
      const refused = refusal(from, target);
      if (refused) return json(res, 200, { refused });
      deps.requireActive();
      return json(res, 200, {
        bot: { id: target.id, name: named(target), title: meta(target.title ?? "", target.id, 120), section: department(target), chiefOfStaff: target.chiefOfStaff === true },
        instructions: shown(target.soul ?? "", target.id),
        memory: shown(memory(target.id), target.id),
        routines: routinesOf(target, true),
      });
    }
    const bots = deps.bots()
      .filter((target) => !refusal(from, target))
      .map((target) => ({ id: target.id, name: named(target), section: department(target), routines: routinesOf(target, false) }))
      .filter((row) => row.routines.length > 0);
    deps.requireActive();
    return json(res, 200, {
      bots,
      note: "Every scheduled automation of the bots this person can see; a bot with none is not listed, and a bot they cannot see is not named here at all. Ask about one by id with inspect_bot_profile to hear why.",
    });
  };
}
