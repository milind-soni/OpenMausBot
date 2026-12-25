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
    levelOf: () => "edit", wireBot: (one) => one as unknown as WireBot, publicGroupState: () => null, broadcast: () => {}, audienceChanged: () => {}, openRefusal: () => refused,
  });
  return { bot, put: (next: BotAccess) => callRoute(routes, { method: "PUT", path: "/api/bots/notes/access", auth: RUI, body: next }) };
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
