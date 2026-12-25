import { activeLocale, t } from "@/lib/i18n";
import { botOwner } from "../../../shared/bot-owner";
import type { TeamRow } from "./list";

/** Past this many bots the first message names two of them "and more". */
const NAMED = 3;

export interface FirstChatFacts {
  bot: string;
  team: string;
  /** The person's own first name; empty when they gave none. */
  person: string;
  /** They were invited, rather than set the team up themselves. */
  invited: boolean;
  /** The first name of who invited them, when the team knows. */
  inviter: string;
  /** The bots others made that they can write to. */
  ready: readonly string[];
  /** No AI answers yet: who connects it, or "" when nobody can be named. */
  aiWaitsFor?: string;
}

/** The names of the listed bots a person was given: not their own, not one they may only look at. */
export function readyBots(rows: readonly TeamRow[], viewer: string | null): string[] {
  return rows.flatMap((row) => (row.kind === "bot" && !row.bot.defaultBot && row.bot.yourAccess !== "view" && (viewer === null || botOwner(row.bot) !== viewer) ? [row.bot.name] : []))
    .sort((a, b) => a.localeCompare(b));
}

const listed = (names: readonly string[]) => new Intl.ListFormat(activeLocale(), { style: "long", type: "conjunction" }).format(names);

function whatIsReady({ ready, team, aiWaitsFor }: FirstChatFacts): string {
  if (aiWaitsFor !== undefined) return aiWaitsFor ? t("teamHome.noAi", { person: aiWaitsFor, team }) : t("teamHome.noAiOwner", { team });
  if (!ready.length) return t("teamHome.none");
  if (ready.length === 1) return t("teamHome.readyOne", { bot: ready[0]! });
  return ready.length > NAMED ? t("teamHome.readyMany", { first: ready[0]!, second: ready[1]! }) : t("teamHome.ready", { bots: listed(ready) });
}

/** What a person's own MausBot says first on their team, a bubble each. */
export function firstChatLines(facts: FirstChatFacts): string[] {
  const { bot, team, person, invited, inviter } = facts;
  const hi = person ? t("teamHome.hi", { person, bot }) : t("teamHome.hiAnyone", { bot });
  if (!invited) return [`${hi} ${t("teamHome.owner", { team })}`];
  return [`${hi} ${inviter ? t("teamHome.invited", { person: inviter, team }) : t("teamHome.joined", { team })}`, whatIsReady(facts)];
}
