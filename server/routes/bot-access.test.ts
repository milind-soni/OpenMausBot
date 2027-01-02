import { describe, expect, it } from "vitest";

import type { BotAccess } from "../../shared/bot-access.ts";
import type { WireBot } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import type { RuleRefusal } from "../team-rules.ts";
import { createBotAccessRoutes } from "./bot-access.ts";
import { callRoute } from "./call-route.ts";

const RUI = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;
const REFUSED: RuleRefusal = { error: "Only admins of Acme can share a bot with everyone. Ask Ada to share it.", code: "team_rule", rule: "shareWithEveryone" };

function setup(access: BotAccess, refused: RuleRefusal | null = REFUSED) {
  const bot = { id: "notes", name: "Notes", createdBy: "rui@acme.test", access, visibility: "everyone" } as unknown as BotRecord;
  const routes = createBotAccessRoutes({
    team: { id: "team-acme", name: "Acme" }, people: { has: () => true },
    store: { bot: (id: string) => (id === bot.id ? bot : null), patchBot: (_id: string, patch: Partial<BotRecord>) => Object.assign(bot, patch), groups: [], sections: [] } as never,
    levelOf: () => "edit", wireBot: (one) => one as unknown as WireBot, publicGroupState: () => null, broadcast: () => {}, sharingChange: () => () => {}, openRefusal: () => refused,
  });
  const send = (method: string) => (body: unknown) => callRoute(routes, { method, path: "/api/bots/notes/access", auth: RUI, body });
  return { bot, put: send("PUT") as (next: BotAccess) => ReturnType<typeof callRoute>, patch: send("PATCH") };
}
const MARTA = { "marta@acme.test": "chat" as const };

describe("sharing a bot when only admins may share with everyone", () => {
  it("refuses opening it to everyone, or giving everyone more", async () => {
    const closed = setup({ everyone: "none", people: {} });
    expect(await closed.put({ everyone: "chat", people: {} })).toEqual({ status: 403, body: REFUSED });
    expect(closed.bot.access).toEqual({ everyone: "none", people: {} });
    expect((await setup({ everyone: "chat", people: {} }).put({ everyone: "edit", people: {} })).status).toBe(403);
    expect((await setup({ everyone: "none", people: {} }, null).put({ everyone: "chat", people: {} })).status).toBe(200);
  });

  it("still shares it with named people, keeps what is open open, and lets its owner narrow it", async () => {
    expect((await setup({ everyone: "none", people: {} }).put({ everyone: "none", people: MARTA })).status).toBe(200);
    expect((await setup({ everyone: "chat", people: {} }).put({ everyone: "chat", people: MARTA })).status).toBe(200);
    const narrowed = setup({ everyone: "edit", people: {} });
    expect((await narrowed.put({ everyone: "chat", people: {} })).status).toBe(200);
    expect((await narrowed.put({ everyone: "none", people: {} })).status).toBe(200);
    expect((await narrowed.put({ everyone: "chat", people: {} })).status, "once narrowed, opening it again is new").toBe(403);
  });
});

describe("a bot's sharing sent whole, as phones, older apps, the command line and the SDK send it", () => {
  it("is set as it is sent: whoever it leaves out is taken off, whoever it names has that level", async () => {
    const { bot, put } = setup({ everyone: "none", people: { ...MARTA, "bob@acme.test": "view" } });
    const sent: BotAccess = { everyone: "view", people: { "bob@acme.test": "edit", "eve@acme.test": "chat" } };
    expect((await setup({ everyone: "none", people: {} }).put(sent)).status, "held to the team's rule").toBe(403);
    const answer = await put({ ...sent, everyone: "none" });
    expect(answer).toMatchObject({ status: 200, body: { bot: { id: "notes", access: { ...sent, everyone: "none" } } } });
    expect(bot.access).toEqual({ ...sent, everyone: "none" });
    expect((await put({ everyone: "none" } as BotAccess)).status, "half a sharing is refused, not merged").toBe(400);
    expect((await put({ everyone: "none", people: {} })).status).toBe(200);
    expect(bot.access).toEqual({ everyone: "none", people: {} });
  });
});

describe("one change to a bot's sharing", () => {
  it("takes off a whole domain an older list carries", async () => {
    const { bot, patch } = setup({ everyone: "none", people: { ...MARTA, "@acme.test": "chat" } });
    expect((await patch({ people: { "@acme.test": null } })).status).toBe(200);
    expect(bot.access).toEqual({ everyone: "none", people: MARTA });
  });

  it("leaves what it doesn't name, so two people sharing at once both succeed", async () => {
    const { bot, patch } = setup({ everyone: "none", people: MARTA });
    const [bob, eve] = await Promise.all([patch({ people: { "Bob@acme.test": "chat" } }), patch({ people: { "eve@acme.test": "edit" } })]);
    expect([bob.status, eve.status]).toEqual([200, 200]);
    expect(bot.access).toEqual({ everyone: "none", people: { ...MARTA, "bob@acme.test": "chat", "eve@acme.test": "edit" } });
    expect(bot.visibility).toEqual({ people: ["rui@acme.test", "marta@acme.test", "bob@acme.test", "eve@acme.test"] });
    await patch({ people: { "marta@acme.test": null, "nobody@acme.test": null } });
    expect(bot.access).toEqual({ everyone: "none", people: { "bob@acme.test": "chat", "eve@acme.test": "edit" } });
  });

  it("is held to what replacing the whole is", async () => {
    const { bot, patch } = setup({ everyone: "none", people: MARTA });
    expect(await patch({ everyone: "chat" })).toEqual({ status: 403, body: REFUSED });
    for (const wrong of [{ everyone: "all" }, { everyone: null }, { people: { "marta@acme.test": "none" } }, { people: { marta: "chat" } }, { owner: "x" }, null]) expect((await patch(wrong)).status, JSON.stringify(wrong)).toBe(400);
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`p${index}@acme.test`, "chat"]));
    expect((await patch({ people: many })).status, "together too many").toBe(400);
    expect(bot.access).toEqual({ everyone: "none", people: MARTA });
  });
});
