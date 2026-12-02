import { teammateMentions, withoutPersonTags, type MentionablePerson } from "./person-mention.ts";
import { resolveMentions } from "./room-mentions.ts";

/** Whether a person's message @-tags at least one teammate without targeting any bot, department, or @everyone.
 * Used on Team Clouds so teammates can talk to each other inside a thread without waking a bot. */
export function mentionsOnlyTeammates(
  text: string,
  options: {
    people: readonly MentionablePerson[];
    botNames: readonly string[];
    departmentNames?: readonly string[];
    hasExplicitBotOrDept?: boolean;
    everyoneTagged?: boolean;
  },
): boolean {
  if (options.hasExplicitBotOrDept || options.everyoneTagged || !options.people.length) return false;
  const personNames = options.people.flatMap((person) => person.names);
  const nonPersonText = withoutPersonTags(text, personNames, options.botNames);
  if (resolveMentions(nonPersonText, options.botNames.map((name) => ({ name }))).bots.length > 0) return false;
  const reserved = options.departmentNames?.length
    ? [...options.botNames, ...options.departmentNames]
    : options.botNames;
  return teammateMentions(text, options.people, reserved).length > 0;
}
