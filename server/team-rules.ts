// What a team's members may do, kept in team-rules.json, asked for the person behind a request or a bot's turn.
// Security invariants: a rule only ever restricts. Who is an admin is read from the person's role on the team, never from
// a session's scopes: the sign-in that moves a member's bot in carries the admin scope. Work no one person is behind is
// nobody's to be allowed, and a file that can't be read holds every rule to the admins.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { botOwner, nameFromEmail } from "../shared/bot-owner.ts";
import { OPEN_TEAM_RULES, parseTeamRulesPatch, ruleAllows, TEAM_RULE_NAMES, TEAM_RULE_REFUSED, type TeamRule, type TeamRules } from "../shared/team-rules.ts";
import type { TeamSetupRequest } from "../shared/team-setup.ts";
import { writeFileAtomic } from "./atomic.ts";
import { accessOf } from "./bot-visibility.ts";
import type { CloudTeam } from "./cloud-team.ts";
import { departmentShares } from "./department-access.ts";
import { personKey } from "./person-key.ts";
import { ownerOrAdmin, type RequestAuth } from "./request-auth.ts";
import { serverLine, type LineLanguage } from "./server-lines.ts";
import type { BotRecord } from "./store.ts";
import type { TeamPerson } from "./team-people.ts";

export const TEAM_RULES_FILE = "team-rules.json";

const HELD_RULES: Readonly<TeamRules> = { makeBots: "admins", shareWithEveryone: "admins", connectApps: "admins" };

/** Whoever asks: a member by person key, or nobody the server can name. */
export interface Asker { person?: string; admin: boolean }
/** The answer to a request a rule refuses, as the page gets it. */
export interface RuleRefusal { error: string; code: typeof TEAM_RULE_REFUSED; rule: TeamRule }
interface RuleChange { rule: TeamRule; before: TeamRules[TeamRule]; after: TeamRules[TeamRule] }

export interface TeamRulesDeps {
  team: Pick<CloudTeam, "name">;
  dataDir: string;
  /** The members the Admin paired here, with their role. */
  people(): readonly TeamPerson[];
  /** The name a member chose, or their address when they chose none. */
  personName(person: string): string | undefined;
  language: LineLanguage;
  /** The person this turn acts for, else whose conversation or routine it is, else nobody. */
  turnPerson(turn: { threadId: string; generation?: string }): string | null | undefined;
  bot(id: string): BotRecord | null | undefined;
}

export type TeamRulesHost = ReturnType<typeof createTeamRules>;

function readRules(file: string): TeamRules {
  try {
    const kept = parseTeamRulesPatch(JSON.parse(readFileSync(file, "utf8")));
    if (kept) return { ...OPEN_TEAM_RULES, ...kept };
    console.warn(`team rules: ${file} is not a rules file; only admins may do what the rules are about until one saves them again`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...OPEN_TEAM_RULES };
    console.warn(`team rules: ${file} can't be read; only admins may do what the rules are about until one saves them again`);
  }
  return { ...HELD_RULES };
}

export function createTeamRules(deps: TeamRulesDeps) {
  const file = join(deps.dataDir, TEAM_RULES_FILE);
  let rules = readRules(file);

  const keyOf = (member: TeamPerson) => personKey({ id: "", email: member.email });
  const isAdmin = (person: string | null | undefined) => {
    const member = person ? deps.people().find((each) => keyOf(each) === person) : undefined;
    return member !== undefined && member.role !== "member";
  };

  /** The admin who was here last: the one most likely to answer. */
  const adminToAsk = (language: string | undefined): string => {
    const admin = deps.people().filter((member) => member.role !== "member").sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
    if (!admin) return serverLine(language, "server.teamRules.anAdmin");
    const name = deps.personName(keyOf(admin))?.trim();
    return name && !name.includes("@") ? name : nameFromEmail(admin.email);
  };

  type Line = { rule: "makeBots" } | { rule: "shareWithEveryone"; department?: string } | { rule: "connectApps"; app: string };
  const refuse = (asker: Asker, asked: Line): RuleRefusal | null => {
    if (ruleAllows(rules, asked.rule, asker.admin)) return null;
    const language = deps.language(asker.person);
    const words = { team: deps.team.name, who: adminToAsk(language) };
    const error = asked.rule === "makeBots" ? serverLine(language, "server.teamRules.makeBots", words)
      : asked.rule === "connectApps" ? serverLine(language, "server.teamRules.connectApps", { ...words, app: asked.app })
        : asked.department ? serverLine(language, "server.teamRules.shareWithDepartment", { ...words, department: asked.department })
          : serverLine(language, "server.teamRules.shareWithEveryone", words);
    return { error, code: TEAM_RULE_REFUSED, rule: asked.rule };
  };

  const personAsking = (person: string | null | undefined): Asker => ({ ...(person ? { person } : {}), admin: isAdmin(person) });
  const askerOf = (auth: RequestAuth): Asker => {
    if (auth.kind !== "session") return { admin: ownerOrAdmin(auth) };
    const { teamRole } = auth.session;
    return { person: personKey(auth.session), admin: teamRole ? teamRole !== "member" : ownerOrAdmin(auth) };
  };

  /** A bot put in this department is seen by its people, where it wasn't before. */
  const opensToDepartment = (bot: Parameters<typeof departmentShares>[0], from?: string | null) =>
    (bot.section?.trim() || "") !== (from?.trim() || "") && departmentShares(bot);

  /** Why a Chief's team setup asks for more than whoever is behind it may do. A bot it makes is shared as the Chief is. */
  const setupRefusal = (asker: Asker, request: Pick<TeamSetupRequest, "botId" | "operations" | "renameTeams">): RuleRefusal | null => {
    const chief = deps.bot(request.botId);
    const renameFrom = new Map((request.renameTeams ?? []).map((entry) => [entry.to.trim(), entry.from.trim()]));
    for (const operation of request.operations) {
      if (operation.action === "create") {
        const refused = refuse(asker, { rule: "makeBots" });
        if (refused) return refused;
        if (chief && accessOf(chief).everyone !== "none") {
          const shared = refuse(asker, { rule: "shareWithEveryone" });
          if (shared) return shared;
        }
      }
      const before = operation.action === "update" ? deps.bot(operation.botId) : null;
      const section = operation.fields.section ?? before?.section ?? chief?.section;
      const effectiveSection = section ? (renameFrom.get(section.trim()) ?? section) : section;
      const moved = { ...(before ?? { createdBy: (chief && botOwner(chief)) ?? undefined }), section: effectiveSection };
      if (effectiveSection && opensToDepartment(moved, before?.section)) {
        const refused = refuse(asker, { rule: "shareWithEveryone", department: section });
        if (refused) return refused;
      }
    }
    return null;
  };

  const turnAsker = (turn: { threadId: string; generation?: string }) => personAsking(deps.turnPerson(turn));
  /** A refusal as the bot that asked reads it. */
  const forBot = (refused: RuleRefusal | null): string | null =>
    refused && `${refused.error} Nothing was changed. Don't try it another way. Reply with that one line and nothing more about it.`;

  return {
    read: (): TeamRules => ({ ...rules }),

    /** Saves the rules this names and answers with the ones it changed. A failed save changes nothing. */
    change(patch: Partial<TeamRules>): RuleChange[] {
      const next = { ...rules, ...patch };
      writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      const before = rules;
      rules = next;
      return TEAM_RULE_NAMES.filter((rule) => before[rule] !== next[rule]).map((rule) => ({ rule, before: before[rule], after: next[rule] }));
    },

    mayChange: (auth: RequestAuth): boolean => askerOf(auth).admin,
    makeRefusal: (auth: RequestAuth) => refuse(askerOf(auth), { rule: "makeBots" }),
    /** `department`: opening a bot to that department's people instead of to everyone. */
    openRefusal: (auth: RequestAuth, department?: string) => refuse(askerOf(auth), { rule: "shareWithEveryone", ...(department ? { department } : {}) }),
    /** Why this member may not add an app nobody set up for them. */
    addAppRefusal: (person: string, app: string) => refuse(personAsking(person), { rule: "connectApps", app }),

    turnMakeRefusal: (turn: { threadId: string; generation?: string }) => forBot(refuse(turnAsker(turn), { rule: "makeBots" })),
    turnSetupRefusal: (turn: { threadId: string; generation?: string }, request: Pick<TeamSetupRequest, "botId" | "operations" | "renameTeams">) => forBot(setupRefusal(turnAsker(turn), request)),
  };
}
