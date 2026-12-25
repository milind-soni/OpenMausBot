// Security invariant: on a Team Cloud a bot changes a bot's own setup (its profile, its default model, a Chief's setup of
// others) for a person only when that person could change it themselves: "Can edit" on the bot being changed, and for a
// deletion what the app asks of them too. Everyone whose words are in the turn needs it, so a line sent into someone else's
// turn adds nothing. Known open risk: a routine and a bot's own work act for nobody and are not held to a person's level,
// though someone who may only chat can write a routine.
import { atLeast, type BotAccessLevel } from "../shared/bot-access.ts";
import { botOwner } from "../shared/bot-owner.ts";
import type { TeamSetupRequest } from "../shared/team-setup.ts";
import type { AccessBot } from "./bot-visibility.ts";
import { refusalFor } from "./host/bot-access-gate.ts";
import { sharedBeyondOwner } from "./host/member-bots.ts";
import { personKey } from "./person-key.ts";

export type TeamMember = { email: string; role: string };
type Turn = { threadId: string; generation: string };

export interface ProfileEditRightDeps {
  bot(id: string): (AccessBot & { id: string; name: string }) | null | undefined;
  people(): readonly TeamMember[];
  /** What this person may do with the bot; undefined: a line that names no one, held to what everyone may do. */
  level(person: TeamMember | undefined, botId: string): BotAccessLevel;
  /** Whoever wrote in the turn since its request line (null: a line naming no one); null when it has no request line. */
  writers(threadId: string, generation: string): ReadonlyArray<string | null> | null;
  /** The person handed-on work acts for. */
  requester(threadId: string, generation: string): string | null;
  /** A routine, webhook or other automation started the conversation's latest turn. */
  automated(threadId: string): boolean;
  /** The person who last wrote in the conversation, or whom it was opened for. */
  lastPerson(threadId: string): string | undefined;
  /** The key of a conversation that is private to nobody. */
  nobody: string;
}

export function createProfileEditRight(deps: ProfileEditRightDeps) {
  const behind = ({ threadId, generation }: Turn): ReadonlyArray<string | null> => {
    const writers = deps.writers(threadId, generation);
    if (writers) return writers;
    const person = deps.requester(threadId, generation) ?? (deps.automated(threadId) ? undefined : deps.lastPerson(threadId));
    return person && person !== deps.nobody ? [person] : [];
  };
  const everyoneMay = (turn: Turn, may: (person: TeamMember | undefined) => boolean) => {
    const members = deps.people();
    return behind(turn).every((key) => {
      const person = key === null ? undefined : members.find(({ email }) => personKey({ id: "", email }) === key);
      return (key === null || person !== undefined) && may(person);
    });
  };
  const forBot = (why: string) => `${why} Nothing changed. Tell the person that in one short sentence, and that they can ask an admin.`;
  /** Why this turn may not change the bot, or null. */
  const edit = (turn: Turn, botId: string): string | null => {
    const bot = deps.bot(botId);
    return !bot || everyoneMay(turn, (person) => atLeast(deps.level(person, bot.id), "edit")) ? null : forBot(refusalFor(bot.name, "edit").error);
  };
  return {
    edit,
    /** Why this turn may not have a Chief's setup done, or null. */
    setup(turn: Turn, { operations, deletion }: Pick<TeamSetupRequest, "operations" | "deletion">): string | null {
      const deleted = deletion && deps.bot(deletion.botId);
      const mayDelete = (person: TeamMember | undefined) => person?.role === "owner" || person?.role === "admin"
        || (deleted != null && person !== undefined && botOwner(deleted) === person.email && !sharedBeyondOwner(deleted));
      if (deleted && !everyoneMay(turn, mayDelete)) return forBot(`Only an admin can delete ${deleted.name}, or its owner while nobody else can use it.`);
      return operations.filter(({ action }) => action === "update").map(({ botId }) => edit(turn, botId)).find((refused) => refused !== null) ?? null;
    },
  };
}
