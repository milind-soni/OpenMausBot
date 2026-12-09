// A bot made inside a department on a Team Cloud, through the create route with the bodies New bot sends for each
// "Who can use it" choice. The department's people see a bot filed there by default; nobody else does, and nothing is
// open to everyone unless that was the choice.
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { WireBot } from "../shared/wire.ts";
import { memberBot, VisibleSet, type DepartmentRule, type Viewer } from "./bot-visibility.ts";
import { DATA_DIR, type AppConfig } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { audienceOf, configureDepartmentAccess, departmentHasExtraPeople, departmentLevel, departmentShares, inDepartment } from "./department-access.ts";
import { privateUntilShared } from "./new-bot-sharing.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createBotCreateRoutes, type BotCreateRouteDeps } from "./routes/bots-create.ts";
import { PASS, type RouteContext } from "./routes/table.ts";
import { departmentPeopleNow, ensureSections, writeDepartmentMembers } from "./section-context.ts";
import { Store, type BotRecord } from "./store.ts";

const OLIVE = "olive@acme.test", MIRA = "mira@acme.test", LEO = "leo@acme.test", GUEST = "guest@elsewhere.test";
const ORGANIZATION = new Set([OLIVE, MIRA, LEO]);
const RULE: DepartmentRule = { audience: audienceOf, level: departmentLevel, member: inDepartment, shares: departmentShares, extraPeople: departmentHasExtraPeople };
const TEAM = { of: () => "team" as const, person: null };
const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const PRIVATE = { everyone: "none", people: {} };

const member = (email: string): Viewer => ({ kind: "member", email });

function teamCloud() {
  const store = Object.assign(new Store(() => sonnet), { newBotSharing: privateUntilShared });
  const handler = createBotCreateRoutes({
    store, cfg: {} as AppConfig, presetStore: { resolve: () => null }, orgInstallStatuses: () => new Map(),
    hostedWorkspace: false, hostedFullAccessRefusal: "", desktopManaged: true, maxWorkspaceBots: 100, paused: () => false,
    cloudOwnerKey: null, hostedModels: null, cloudRoutineAuthors: null, routines: () => null, storedAvatarExists: () => false,
    defaultSelection: async () => sonnet, checkedModelSelection: (raw: unknown) => ({ ok: true, selection: raw as ModelSelection }),
    cloudOwnerSession: () => false, wireBot: (record: BotRecord) => record as unknown as WireBot,
    team: { name: "Acme", people: { has: (email: string) => ORGANIZATION.has(email) } },
  } as unknown as BotCreateRouteDeps);
  const auth = { kind: "session", scopes: ["admin", "client"], session: { id: "s", email: OLIVE, membershipAuthority: "team" } } as unknown as RequestAuth;
  const create = async (body: Record<string, unknown>): Promise<BotRecord> => {
    const sent: Array<{ status: number; body: any }> = [];
    const out = await handler({
      req: { headers: {} } as unknown as IncomingMessage, res: {} as ServerResponse, url: new URL("http://localhost/api/bots"),
      path: "/api/bots", method: "POST", auth,
      json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    expect(out).not.toBe(PASS);
    expect(sent[0]!.status, JSON.stringify(sent[0]!.body)).toBe(201);
    return store.bot(sent[0]!.body.bot.id)!;
  };
  const sees = (bot: BotRecord, email: string) => new VisibleSet([bot], [], member(email), undefined, TEAM, RULE);
  return { create, sees };
}

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  configureDepartmentAccess({ member: (email) => ORGANIZATION.has(email), people: departmentPeopleNow });
  ensureSections(["Marketing", "Engineering"]);
  writeDepartmentMembers("Marketing", [{ name: "Olive", email: OLIVE }, { name: "Mira", email: MIRA }, { name: "Guest", email: GUEST }]);
  writeDepartmentMembers("Engineering", [{ name: "Leo", email: LEO }]);
});
afterEach(() => configureDepartmentAccess(null));

describe("a bot made in a department", () => {
  it("is seen by that department's people by default, and by nobody outside it", async () => {
    const { create, sees } = teamCloud();
    const echo = await create({ name: "Echo", section: "Marketing", useDefaults: false });
    expect(echo.section).toBe("Marketing");
    expect(echo.access, "nothing of its own is shared: the department's list is what gives it").toEqual(PRIVATE);
    expect(echo.visibility).toEqual({ people: [OLIVE] });

    expect(sees(echo, MIRA).bot(echo.id)).toBe(true);
    expect(sees(echo, MIRA).level(echo.id)).toBe("chat");
    expect(sees(echo, MIRA).thread(echo.threadId)).toBe(true);
    expect(memberBot(echo, sees(echo, MIRA))).toMatchObject({ departmentShared: true, onlyPeopleAdded: true });

    expect(sees(echo, LEO).bot(echo.id), "a teammate in another department").toBe(false);
    expect(sees(echo, LEO).level(echo.id)).toBe("none");
    expect(sees(echo, LEO).thread(echo.threadId)).toBe(false);
    expect(sees(echo, GUEST).bot(echo.id), "listed, but not in the organization").toBe(false);
  });

  it("follows the department's list as it changes, never widening to everyone", async () => {
    const { create, sees } = teamCloud();
    const echo = await create({ name: "Echo", section: "Marketing", useDefaults: false });
    writeDepartmentMembers("Marketing", [{ name: "Olive", email: OLIVE }]);
    expect(sees(echo, MIRA).bot(echo.id)).toBe(false);
    writeDepartmentMembers("Marketing", [{ name: "Olive", email: OLIVE }, { name: "Leo", email: LEO }]);
    expect(sees(echo, LEO).bot(echo.id)).toBe(true);
    expect(sees(echo, MIRA).bot(echo.id)).toBe(false);
  });

  it("is only its maker's when Only me files it outside any department", async () => {
    const { create, sees } = teamCloud();
    const mine = await create({ name: "Notes", section: "", useDefaults: false });
    expect(mine.section).toBeUndefined();
    expect(mine.access).toEqual(PRIVATE);
    for (const email of [MIRA, LEO]) expect(sees(mine, email).bot(mine.id)).toBe(false);
  });

  it("is everyone's only when Everyone was chosen", async () => {
    const { create, sees } = teamCloud();
    const open = await create({ name: "Herald", section: "Marketing", visibility: "everyone", useDefaults: false });
    expect(open.access).toBeUndefined();
    expect(open.visibility).toBeUndefined();
    for (const email of [MIRA, LEO]) expect(sees(open, email).bot(open.id)).toBe(true);
  });
});
