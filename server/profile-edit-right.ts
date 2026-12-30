// Security invariant: on a Team Cloud a bot changes a bot's own setup (its profile, its default model, its skills, its
// automations, a Chief's setup of others) for a person only when that person could change it themselves: "Can edit" on the
// bot being changed, and for a deletion what the app asks of them too. Everyone whose words are in the turn needs it, so a
// line sent into someone else's turn adds nothing. A routine's run is held to its author; a turn no known person is behind
// (a webhook, an outside message, a line that names nobody) changes nothing.
import { atLeast, type BotAccessLevel } from "../shared/bot-access.ts";
import { botOwner } from "../shared/bot-owner.ts";
import type { TeamSetupRequest } from "../shared/team-setup.ts";
import type { AccessBot } from "./bot-visibility.ts";
import { refusalFor } from "./host/bot-access-gate.ts";
import { sharedBeyondOwner } from "./host/member-bots.ts";
import { personKey } from "./person-key.ts";

export type TeamMember = { email: string; role: string };
type Turn = { threadId: string; generation: string };

/** The tools beside profile, model, skills and automations that change a bot's setup for everyone who uses it. */
const SETUP_PATHS: ReadonlySet<string> = new Set([
  "/api/internal/main-thread", "/api/internal/folders", "/api/internal/home-widgets/unpin",
]);
export const changesSetup = (method: string, path: string): boolean => method === "POST" && SETUP_PATHS.has(path);

export interface ProfileEditRightDeps {
  bot(id: string): (AccessBot & { id: string; name: string }) | null | undefined;
  people(): readonly TeamMember[];
  level(person: TeamMember, botId: string): BotAccessLevel;
  /** Everyone whose words the turn works on; null: a line that names nobody. */
  behind(turn: Turn): ReadonlyArray<string | null>;
  /** The person a schedule or a webhook is the work of, and the bots it reaches. */
  routine(id: string): { author: string | null; botIds: readonly string[] } | undefined;
  /** The routine whose run this turn is. */
  running(threadId: string): string | undefined;
  /** Outside work wrote this routine, so its runs are confined like the turn that wrote it. */
  fromOutside(routineId: string): boolean;
}

export function createProfileEditRight(deps: ProfileEditRightDeps) {
  const everyoneMay = (turn: Turn, may: (person: TeamMember) => boolean) => {
    const members = deps.people(), behind = deps.behind(turn);
    return behind.length > 0 && behind.every((key) => {
      const person = members.find(({ email }) => personKey({ id: "", email }) === key);
      return person !== undefined && may(person);
    });
  };
  /** A refusal as the bot that asked reads it. */
  const forBot = (why: string) => `${why} Nothing changed. Tell the person that in one short sentence, and that they can ask an admin.`;
  const needs = (turn: Turn, botId: string, level: "chat" | "edit"): string | null => {
    const bot = deps.bot(botId);
    return !bot || everyoneMay(turn, (person) => atLeast(deps.level(person, bot.id), level)) ? null : forBot(refusalFor(bot.name, level).error);
  };
  /** Why this turn may not change the bot, or null. */
  const edit = (turn: Turn, botId: string) => needs(turn, botId, "edit");
  /** Whether someone on the team may no longer use a bot. One who left is not meant: what was theirs is handed on or
   * deleted as they go. */
  const lost = (key: string | null, botId: string): boolean => {
    const person = key === null ? undefined : deps.people().find(({ email }) => personKey({ id: "", email }) === key);
    return person !== undefined && Boolean(deps.bot(botId)) && !atLeast(deps.level(person, botId), "chat");
  };
  return {
    edit,
    forBot,
    lost,
    /** Whether everyone the turn works for may see the bot. */
    sees: (turn: Turn, botId: string): boolean => everyoneMay(turn, (person) => deps.level(person, botId) !== "none"),
    /** Whether the person a routine or a webhook is the work of may no longer use a bot it reaches. */
    barred(routineId: string): boolean {
      const routine = deps.routine(routineId);
      return routine?.botIds.some((botId) => lost(routine.author, botId)) === true;
    },
    /** Everyone the turn works for, as a rule about something other than one bot weighs them; none when one of them is not
     * a member here. */
    people(turn: Turn): Array<{ key: string; admin: boolean; level(botId: string): BotAccessLevel }> {
      const members = deps.people();
      const known = deps.behind(turn).map((key) => members.find(({ email }) => personKey({ id: "", email }) === key));
      return known.every((person) => person !== undefined)
        ? known.map((person) => ({ key: personKey({ id: "", email: person.email }), admin: person.role !== "member", level: (botId) => deps.level(person, botId) })) : [];
    },
    /** Why this turn may not make or change an automation of this bot, or null: a schedule takes what its own page asks
     * ("Can use" for a new one or their own, "Can edit" for anyone else's), a webhook or an app event "Can edit". A run
     * nobody is behind may still change its own schedule and one outside work wrote, and make one that is nobody's. */
    automation(turn: Turn, botId: string, { kind, routineId }: { kind: string; routineId?: string }): string | null {
      if (kind !== "schedule") return edit(turn, botId);
      const behind = deps.behind(turn), routine = routineId ? deps.routine(routineId) : undefined;
      if (!behind.length && (!routineId || deps.running(turn.threadId) === routineId || deps.fromOutside(routineId))) return null;
      const own = !routine || (behind.length === 1 && behind[0] === routine.author);
      return [...new Set([botId, ...(routine?.botIds ?? [])])].map((id) => needs(turn, id, own ? "chat" : "edit")).find((refused) => refused !== null) ?? null;
    },
    /** Why this turn may not have a Chief's setup done, or null. */
    setup(turn: Turn, { operations, deletion, renameTeams, deleteEmptyTeams, sectionOrder }: Pick<TeamSetupRequest, "operations" | "deletion" | "renameTeams" | "deleteEmptyTeams" | "sectionOrder">): string | null {
      const isAdmin = (person: TeamMember) => person.role === "owner" || person.role === "admin";
      if ((renameTeams?.length || deleteEmptyTeams?.length || sectionOrder?.length) && !everyoneMay(turn, isAdmin)) {
        return forBot("Only an admin can rename, delete, or reorder departments.");
      }
      const deleted = deletion && deps.bot(deletion.botId);
      const mayDelete = (person: TeamMember) => isAdmin(person)
        || (deleted != null && botOwner(deleted) === person.email && !sharedBeyondOwner(deleted));
      if (deleted && !everyoneMay(turn, mayDelete)) return forBot(`Only an admin can delete ${deleted.name}, or its owner while nobody else can use it.`);
      return operations.filter(({ action }) => action === "update").map(({ botId }) => edit(turn, botId)).find((refused) => refused !== null) ?? null;
    },
  };
}
