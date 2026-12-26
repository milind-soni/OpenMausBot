// A team's spending limit was reached: everyone who can raise it reads so from their own MausBot, one line and one
// notification each.
import type { TeamRole } from "../cloud-team.ts";
import { limitNews, type ReachedLimit } from "../limit-lines.ts";
import { personKey } from "../person-key.ts";
import { serverLine, type LineLanguage } from "../server-lines.ts";
import type { Delivery } from "./person-inbox.ts";

interface LimitNoticeDeps {
  /** The team's current members. */
  people(): ReadonlyArray<{ email: string; role: TeamRole }>;
  /** Every person's inbox, made after this. */
  inbox(): {
    home(person: string): { bot: { id: string; name: string } } | null;
    deliver(person: string, delivery: Delivery): unknown;
  };
  /** The language of a line for this person. */
  language: LineLanguage;
}

/** Whether anyone could be told. */
export const createLimitNotice = ({ people, inbox, language }: LimitNoticeDeps) => (limit: ReachedLimit): boolean => {
  let told = false;
  for (const { email, role } of people()) {
    if (role === "member") continue;
    const person = personKey({ id: "", email }), own = inbox().home(person)?.bot, theirs = language(person);
    if (!own) continue;
    inbox().deliver(person, { kind: "notice", from: { name: own.name, botId: own.id }, notify: "spend", title: serverLine(theirs, "server.limit.title"), text: limitNews(limit, theirs) });
    told = true;
  }
  return told;
};
