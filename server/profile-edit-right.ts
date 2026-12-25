// Security invariant: on a Team Cloud a bot changes a bot's own setup (its profile, its default model) for a person only
// when that person could change it themselves: "Can edit" on the bot being changed. Everyone whose words are in the turn
// needs it, so a line sent into someone else's turn adds nothing. Known open risk: a routine and a bot's own work act for
// nobody and are not held to a person's level, though someone who may only chat can write a routine.
import { atLeast, type BotAccessLevel } from "../shared/bot-access.ts";
import { refusalFor } from "./host/bot-access-gate.ts";
import { personKey } from "./person-key.ts";

export type TeamMember = { email: string; role: string };
type Turn = { threadId: string; generation: string };

export interface ProfileEditRightDeps {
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
  /** Why this turn may not change `bot`, or null. */
  return function editRefusal(turn: Turn, bot: { id: string; name: string }): string | null {
    const members = deps.people();
    const mayEdit = (key: string | null) => {
      const person = key === null ? undefined : members.find(({ email }) => personKey({ id: "", email }) === key);
      return key === null || person ? atLeast(deps.level(person, bot.id), "edit") : false;
    };
    return behind(turn).every(mayEdit) ? null
      : `${refusalFor(bot.name, "edit").error} Nothing changed. Tell the person that in one short sentence, and that they can ask an admin.`;
  };
}
