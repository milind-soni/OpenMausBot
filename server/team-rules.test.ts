import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OPEN_TEAM_RULES } from "../shared/team-rules.ts";
import type { DepartmentPerson } from "../shared/departments.ts";
import type { TeamSetupOperation } from "../shared/team-setup.ts";
import { configureDepartmentAccess } from "./department-access.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { BotRecord } from "./store.ts";
import { createTeamRules, TEAM_RULES_FILE, type TeamRulesDeps } from "./team-rules.ts";

const key = (email: string) => personKey({ id: "", email });
const OLIVE = "olive@acme.test", ADA = "ada@acme.test", RUI = "rui@acme.test";
const member = (email: string, role: "owner" | "admin" | "member", lastSeenAt: number) => ({ email, role, firstSeenAt: 0, lastSeenAt });
const session = (email: string, teamRole: string, scopes: string[]) => ({ kind: "session", via: "bearer", scopes, session: { id: `s-${email}`, email, teamRole, scopes, membershipAuthority: "team" } }) as unknown as RequestAuth;
const rui = session(RUI, "member", ["client"]), ada = session(ADA, "admin", ["admin", "client"]);

let dataDir = "";
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-team-rules-")); });
afterEach(() => { configureDepartmentAccess(null); vi.restoreAllMocks(); rmSync(dataDir, { recursive: true, force: true }); });

const TURNS: Record<string, string | null> = { "rui-chat": key(RUI), "ada-chat": key(ADA), routine: null };
function setup(over: Partial<TeamRulesDeps> = {}) {
  const bots: Array<Partial<BotRecord>> = [
    { id: "chief", name: "Clive", createdBy: ADA, visibility: { people: [] }, access: { everyone: "none", people: {} } },
    { id: "open-chief", name: "Olga", createdBy: ADA, visibility: "everyone", access: { everyone: "chat", people: {} } },
    { id: "own", name: "Notes", createdBy: RUI, visibility: { people: [] }, access: { everyone: "none", people: {} } },
    { id: "sales-bot", name: "Quotes", section: "Sales", createdBy: RUI, visibility: { people: [] }, access: { everyone: "none", people: {} } },
  ];
  return createTeamRules({
    team: { name: "Acme" }, dataDir,
    people: () => [member(OLIVE, "owner", 5), member(ADA, "admin", 9), member(RUI, "member", 20)],
    personName: (person) => (person === key(ADA) ? "Ada" : undefined),
    language: () => undefined, turnPerson: ({ threadId }) => TURNS[threadId], bot: (id) => bots.find((bot) => bot.id === id) as BotRecord | undefined, ...over,
  });
}
const create = (fields: Record<string, unknown> = {}) => ({ action: "create", botId: "new", fields: { name: "New", ...fields } }) as unknown as TeamSetupOperation;
const move = (botId: string, section: string) => ({ action: "update", botId, fields: { section } }) as unknown as TeamSetupOperation;

describe("the team's rules", () => {
  it("let everyone do everything until an admin says otherwise", () => {
    const rules = setup();
    expect(rules.read()).toEqual(OPEN_TEAM_RULES);
    expect(rules.makeRefusal(rui)).toBeNull();
    expect(rules.openRefusal(rui)).toBeNull();
    expect(rules.addAppRefusal(key(RUI), "Linear")).toBeNull();
    expect(rules.turnMakeRefusal({ threadId: "routine" })).toBeNull();
    expect(rules.turnSetupRefusal({ threadId: "rui-chat" }, { botId: "open-chief", operations: [create()] })).toBeNull();
  });

  it("say what changed, and are the same after a restart", () => {
    const rules = setup();
    expect(rules.change({ makeBots: "admins", connectApps: "everyone" })).toEqual([{ rule: "makeBots", before: "everyone", after: "admins" }]);
    expect(rules.change({ makeBots: "admins" })).toEqual([]);
    expect(setup().read()).toEqual({ ...OPEN_TEAM_RULES, makeBots: "admins" });
  });

  it("refuse a member in one plain sentence that names the admin seen last", () => {
    const rules = setup();
    rules.change({ makeBots: "admins", shareWithEveryone: "admins", connectApps: "admins" });
    expect(rules.makeRefusal(rui)).toEqual({ error: "Only admins of Acme can make bots. Ask Ada to make one for you.", code: "team_rule", rule: "makeBots" });
    expect(rules.openRefusal(rui)?.error).toBe("Only admins of Acme can share a bot with everyone. Ask Ada to share it.");
    expect(rules.openRefusal(rui, "Sales")?.error).toBe("Only admins of Acme can share a bot with everyone in Sales. Ask Ada to share it.");
    expect(rules.addAppRefusal(key(RUI), "Linear")).toEqual({ error: "Only admins of Acme can add new apps. Ask Ada to add Linear.", code: "team_rule", rule: "connectApps" });
    for (const auth of [ada, session(OLIVE, "owner", ["admin", "client"])]) {
      expect(rules.makeRefusal(auth)).toBeNull();
      expect(rules.openRefusal(auth)).toBeNull();
    }
    expect(rules.addAppRefusal(key(ADA), "Linear")).toBeNull();
  });

  it("are worded in the language of whoever asks, and say \"an admin\" when none has been here", () => {
    const asked: Array<string | undefined> = [];
    const rules = setup({ language: (person) => { asked.push(person); return undefined; } });
    rules.change({ makeBots: "admins" });
    rules.makeRefusal(rui);
    rules.turnMakeRefusal({ threadId: "rui-chat" });
    expect(asked).toEqual([key(RUI), key(RUI)]);
    expect(setup({ people: () => [member(RUI, "member", 1)] }).makeRefusal(rui)?.error).toBe("Only admins of Acme can make bots. Ask an admin to make one for you.");
    for (const personName of [() => undefined, () => ADA]) expect(setup({ personName }).makeRefusal(rui)?.error).toContain("Ask Ada to");
  });

  it("go by the person's role: a member moving a bot in holds the admin scope and is still a member", () => {
    const rules = setup();
    rules.change({ makeBots: "admins" });
    expect(rules.makeRefusal(session(RUI, "member", ["admin", "client"]))).not.toBeNull();
    expect(rules.makeRefusal({ kind: "loopback", scopes: ["admin", "client"], trust: "service" })).not.toBeNull();
  });

  it("hold a bot to whoever its turn acts for, and work nobody is behind to nobody's rights", () => {
    const rules = setup();
    rules.change({ makeBots: "admins" });
    expect(rules.turnMakeRefusal({ threadId: "rui-chat" })).toMatch(/^Only admins of Acme can make bots\. Ask Ada to make one for you\. Nothing was changed\./u);
    expect(rules.turnMakeRefusal({ threadId: "routine" })).not.toBeNull();
    expect(rules.turnMakeRefusal({ threadId: "ada-chat" })).toBeNull();
  });

  it("leave the rules to the admins when the file can't be read, until one saves them again", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const text of ["{ not json", JSON.stringify({ makeBots: "sometimes" })]) {
      writeFileSync(join(dataDir, TEAM_RULES_FILE), text);
      expect(setup().read()).toEqual({ makeBots: "admins", shareWithEveryone: "admins", connectApps: "admins" });
    }
    setup().change({ ...OPEN_TEAM_RULES });
    expect(setup().read()).toEqual(OPEN_TEAM_RULES);
  });
});

describe("a team setup a bot asks for", () => {
  const people = { Sales: [{ email: RUI }, { email: "marta@acme.test" }] } as unknown as Record<string, DepartmentPerson[]>;
  const setups = (rules: ReturnType<typeof setup>, threadId: string, operations: TeamSetupOperation[], botId = "chief") => rules.turnSetupRefusal({ threadId }, { botId, operations });

  it("makes no bot for a member who may not, and any for an admin", () => {
    const rules = setup();
    rules.change({ makeBots: "admins" });
    expect(setups(rules, "rui-chat", [create()])).toContain("can make bots");
    expect(setups(rules, "ada-chat", [create()])).toBeNull();
    expect(setups(rules, "rui-chat", [{ action: "update", botId: "own", fields: { title: "Notes" } } as unknown as TeamSetupOperation]), "changing one stays allowed").toBeNull();
  });

  it("opens no bot to everyone or to a department's people for a member who may not", () => {
    configureDepartmentAccess({ member: () => true, people: () => people });
    const rules = setup();
    rules.change({ shareWithEveryone: "admins" });
    expect(setups(rules, "rui-chat", [create()], "open-chief"), "a bot made by one everyone has is everyone's").toContain("with everyone. Ask Ada");
    expect(setups(rules, "rui-chat", [create()])).toBeNull();
    expect(setups(rules, "rui-chat", [create({ section: "Sales" })])).toContain("with everyone in Sales. Ask Ada");
    expect(setups(rules, "rui-chat", [move("own", "Sales")])).toContain("with everyone in Sales. Ask Ada");
    expect(setups(rules, "rui-chat", [move("sales-bot", "Sales")]), "it is there already").toBeNull();
    expect(setups(rules, "rui-chat", [move("own", "Empty")]), "nobody is in it").toBeNull();
    expect(setups(rules, "ada-chat", [create({ section: "Sales" })], "open-chief")).toBeNull();
    expect(rules.turnSetupRefusal({ threadId: "rui-chat" }, { botId: "chief", operations: [move("own", "Revenue")], renameTeams: [{ from: "Sales", to: "Revenue" }] }))
      .toContain("with everyone in Revenue. Ask Ada");
    expect(rules.turnSetupRefusal({ threadId: "rui-chat" }, { botId: "chief", operations: [move("sales-bot", "Revenue")], renameTeams: [{ from: "Sales", to: "Revenue" }] }))
      .toBeNull();
  });
});
