// Who can use a bot made with New bot (src/lib/new-bot.ts), on a real Team Cloud: a Personal one is its maker's, a
// Teammate one everyone's, whoever makes it. An Admin and a Member create through different requests.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { makeNewBot, setNewBotNameAsker, type NewBotAnswer } from "../../src/lib/new-bot.ts";
import type { Action, Bot } from "../../src/state/store.tsx";
import { setTeamPeople } from "../../src/state/team-people.ts";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "./cloud-send-fixture.ts";

const PEOPLE = { ada: "admin", bob: "member", eve: "member" } as const;
type Who = keyof typeof PEOPLE;
const address = (who: Who) => `${who}@acme.test`;

describe("who can use a bot made with New bot", () => {
  let fx: CloudSendFixture, team: CloudTeamFixture;
  const tokens = {} as Record<Who, string>;
  const seenBy = async (who: Who, id: string) => ((await team.as(tokens[who], "GET", "/api/bots?messages=0")).body.bots as Array<Bot & { yourAccess?: string }>).find((bot) => bot.id === id);
  const message = async (who: Who, id: string) => (await team.as(tokens[who], "POST", `/api/bots/${id}/messages`, { text: "Hello" })).status;
  const make = async (who: Who, answer: NewBotAnswer, section?: string) => {
    const me = { email: address(who), name: who, role: PEOPLE[who], you: true as const };
    setTeamPeople({ people: [me], me, admin: PEOPLE[who] === "admin", needsYou: [] });
    setNewBotNameAsker(async () => answer);
    const request = async (path: string, init?: RequestInit) => {
      const { status, body } = await team.as(tokens[who], init?.method ?? "GET", path, init?.body ? JSON.parse(String(init.body)) : undefined);
      if (status >= 400) throw new Error(`${init?.method ?? "GET"} ${path}: ${status} ${JSON.stringify(body)}`);
      return body;
    };
    const sent: Action[] = [];
    await makeNewBot({ type: "newBot", section }, [], (action) => sent.push(action), false, request as never);
    expect(sent.filter((action) => action.type === "error")).toEqual([]);
    return sent.find((action) => action.type === "botAdded")!.bot;
  };

  beforeAll(async () => {
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-new-bot-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-new-bot", name: "Acme" } });
    team = fx.team!;
    for (const who of Object.keys(PEOPLE) as Who[]) tokens[who] = (await team.pair({ email: address(who), role: PEOPLE[who] })).token!;
  }, hostTimeout(180_000));
  afterEach(() => { setNewBotNameAsker(null); setTeamPeople(null); });
  afterAll(async () => { await fx?.close(); }, hostTimeout(60_000));

  it.each(["ada", "bob"] as const)("a Personal bot %s makes is not another member's to see or use, even from a department", async (maker) => {
    const made = await make(maker, { name: `${maker}'s notes`, audience: "me", color: "teal" }, "Marketing");
    expect(await seenBy(maker, made.id)).toMatchObject({ yourAccess: "edit", color: "teal" });
    expect((await seenBy(maker, made.id))!.section ?? "").toBe("");
    expect(await seenBy("eve", made.id)).toBeUndefined();
    expect(await message("eve", made.id)).toBeGreaterThanOrEqual(400);
    expect((await team.as(tokens.eve, "POST", `/api/bots/${made.id}/tasks`, {})).status).toBeGreaterThanOrEqual(400);
  }, hostTimeout(60_000));

  it.each(["ada", "bob"] as const)("a Teammate bot %s makes can be used by another member, and changed only by its maker and admins", async (maker) => {
    const made = await make(maker, { name: `${maker}'s triage`, audience: "everyone", color: "pink" });
    expect(await seenBy(maker, made.id)).toMatchObject({ yourAccess: "edit" });
    expect(await seenBy("eve", made.id)).toMatchObject({ yourAccess: "chat", color: "pink" });
    expect(await message("eve", made.id)).toBeLessThan(300);
    expect((await team.as(tokens.eve, "PATCH", `/api/bots/${made.id}`, { name: "Mine now" })).status).toBe(403);
  }, hostTimeout(60_000));

  it("a Teammate bot made in a department can be used by its people and nobody else", async () => {
    expect((await team.as(tokens.ada, "POST", "/api/sidebar-sections", { name: "Sales", botIds: [] })).status).toBeLessThan(300);
    expect((await team.as(tokens.ada, "PUT", "/api/sidebar-sections/members?section=Sales", { people: [{ name: "Eve", email: address("eve") }] })).status).toBe(200);
    const made = await make("ada", { name: "Quoter", audience: "department" }, "Sales");
    expect(await seenBy("eve", made.id)).toMatchObject({ yourAccess: "chat", section: "Sales" });
    expect(await seenBy("bob", made.id)).toBeUndefined();
    const personal = await make("ada", { name: "Ada's quotes", audience: "me" }, "Sales");
    expect(await seenBy("eve", personal.id), "Personal is filed in no department").toBeUndefined();
  }, hostTimeout(60_000));
});
