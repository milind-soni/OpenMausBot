// Whose About me a preference saved in a turn goes to (memory-forget.ts `prefer`): the person whose own words began this
// work, so one line there, which every bot reads in their work, replaces telling each bot. On a Team Cloud that is the
// person the turn acts for (acting-person.ts): their own message, or work handed on from it, and nobody's once another
// person's words joined. On a self-hosted server it is that same person's own About me, the server's one when they are
// the owner, and nobody's when the turn acts for no one person. A routine, a webhook, an outside app and a bot's own
// work save no one's preference.
import type { AboutMe } from "../about-me.ts";
import { layerId, memberAudience } from "../audience.ts";
import type { PreferenceTarget } from "../memory-forget.ts";

type Turn = { threadId: string; generation: string };

export interface PersonPreferenceDeps<T extends Turn> {
  /** A Team Cloud, where each person has an About me of their own. */
  team: boolean;
  aboutMe: Pick<AboutMe, "learn">;
  /** The person this turn acts for, or null. */
  requester(threadId: string, generation: string): string | null;
  /** Off a team: whether a person's own message began this turn's work, directly or handed on. */
  userStarted(turn: T): boolean;
  personName(person: string): string | undefined;
  /** Off a team, on a self-hosted server: whose About me a preference asked for by `actor` here belongs to. "server" is
   * the server's one About me, a key is that member's own, and null is nobody's, which saves nothing: a person who asks
   * in someone else's conversation never writes into that person's profile. */
  selfHostedProfilePerson?(threadId: string, turn: { actor: string | null; generation: string }): "server" | string | null;
  /** The name a member of a self-hosted server chose here. */
  selfHostedName?(person: string): string | undefined;
}

export function createPersonPreference<T extends Turn>(deps: PersonPreferenceDeps<T>) {
  return {
    /** Where `bot`'s turn may save a preference; null when no one person's own words began its work. */
    target(turn: T, bot: { id: string; name: string }): PreferenceTarget | null {
      if (deps.team) {
        const person = deps.requester(turn.threadId, turn.generation);
        if (!person) return null;
        const name = deps.personName(person);
        // Their own layer of this bot, which is how About me finds the person it belongs to.
        const layer = layerId(bot.id, memberAudience(person));
        return { ...(name ? { person: name } : {}), scoped: true, save: (text) => deps.aboutMe.learn({ botId: layer, botName: bot.name }, [text], { ownProfile: true }) };
      }
      if (!deps.userStarted(turn)) return null;
      const whose = deps.selfHostedProfilePerson
        ? deps.selfHostedProfilePerson(turn.threadId, { actor: deps.requester(turn.threadId, turn.generation), generation: turn.generation })
        : "server";
      if (whose === null) return null;
      if (whose === "server") return { save: (text) => deps.aboutMe.learn({ botId: bot.id, botName: bot.name }, [text]) };
      const name = deps.selfHostedName?.(whose);
      const layer = layerId(bot.id, memberAudience(whose));
      return { ...(name ? { person: name } : {}), scoped: true, save: (text) => deps.aboutMe.learn({ botId: layer, botName: bot.name }, [text], { ownProfile: true }) };
    },
  };
}

export type PersonPreference<T extends Turn> = ReturnType<typeof createPersonPreference<T>>;
