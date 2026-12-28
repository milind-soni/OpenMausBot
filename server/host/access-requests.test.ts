import { describe, expect, it } from "vitest";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
import type { Message } from "../store.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RouteContext } from "../routes/table.ts";
import type { BotRecord } from "../store.ts";
import { personKey } from "../person-key.ts";
import { createAccessRequests } from "./access-requests.ts";
import type { Delivery } from "./person-inbox.ts";

const OLIVE = { email: "olive@acme.test", role: "owner" as const };
const ADA = { email: "ada@acme.test", role: "admin" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };
const key = (email: string) => personKey({ id: "", email });

function fixture(bot: Partial<BotRecord>) {
  const threads = new Map<string, Message[]>();
  const homes = new Map([OLIVE, ADA, BOB].map((person) => [key(person.email), `inbox-${person.email}`]));
  const levels: Record<string, BotAccessLevel> = { [OLIVE.email]: "edit", [ADA.email]: "edit", [BOB.email]: "view" };
  const writes: unknown[] = [];
  const audited: Array<{ row: { action: string; after?: unknown }; by: string }> = [];
  const touched: string[] = [], changed: string[] = [];
  const record = { id: "ledger", name: "Ledger", threadId: "t-ledger", createdBy: "gone@acme.test", access: { everyone: "none", people: { [BOB.email]: "view" } }, ...bot } as BotRecord;
  const requests = createAccessRequests({
    team: { id: "team-acme", name: "Acme" } as never,
    store: () => ({
      bot: (id: string) => (id === record.id ? record : undefined),
      messagesFor: (threadId: string) => threads.get(threadId) ?? [],
      patchMessage: (threadId: string, id: string, patch: Partial<Message>) => {
        threads.set(threadId, (threads.get(threadId) ?? []).map((line) => (line.id === id ? { ...line, ...patch } : line)));
        return null;
      },
    }) as never,
    people: () => [OLIVE, ADA, BOB],
    profileName: () => undefined,
    inbox: () => ({
      deliver: (person: string, delivery: Delivery) => {
        const threadId = homes.get(person)!;
        threads.set(threadId, [...threads.get(threadId) ?? [], { id: `line-${threads.get(threadId)?.length ?? 0}`, role: "bot", kind: delivery.card ? "options" : "text", text: delivery.text, at: 0, ...(delivery.card ? { card: delivery.card } : {}) } as Message]);
        return { threadId };
      },
      personOf: (threadId: string) => [...homes].find(([, home]) => home === threadId)?.[0] ?? null,
      home: (person: string) => (homes.has(person) ? { threadId: homes.get(person)! } : null),
      touch: (threadId: string) => { touched.push(threadId); },
      accessAsked: (botId: string, person: string) => [...homes].filter(([, threadId]) => (threads.get(threadId) ?? []).some((line) =>
        line.card?.accessRequest?.botId === botId && key(line.card.accessRequest.email) === person && !line.card.answered)).map(([home]) => home),
    }),
    visibleTo: (viewer) => ({ level: () => levels[viewer.email ?? ""] ?? "none" }) as unknown as VisibleSet,
    levelOf: (auth) => levels[auth.kind === "session" ? auth.session.email ?? "" : ""] ?? "none",
    writeAccess: (_bot, access) => { writes.push(access); return record; },
    changed: (bot) => { changed.push(bot.id); },
    record: (row, by) => { audited.push({ row, by }); },
  });
  const ask = async (email: string) => {
    let answered: { status: number; body: unknown } | undefined;
    const auth = { kind: "session", session: { id: "s", email, membershipAuthority: "team" }, scopes: ["client"] } as unknown as RequestAuth;
    await requests.routes({ path: `/api/bots/${record.id}/access-request`, method: "POST", auth, res: {}, json: (_res: unknown, status: number, body: unknown) => { answered = { status, body }; } } as unknown as RouteContext);
    return answered!;
  };
  const cards = (email: string) => (threads.get(`inbox-${email}`) ?? []).filter((line) => line.card?.accessRequest);
  return { requests, ask, cards, writes, threads, audited, touched, changed, record };
}

describe("asking to chat", () => {
  it("asks every admin when the bot's owner is no longer on the team, and one admin's Allow settles every copy", async () => {
    const { requests, ask, cards, writes, audited, touched } = fixture({});
    expect(await ask(BOB.email)).toMatchObject({ status: 201, body: { asked: [{ email: OLIVE.email }, { email: ADA.email }] } });
    expect((await ask(BOB.email)).status, "asked once").toBe(200);
    expect(cards(OLIVE.email)).toHaveLength(1);
    expect(cards(ADA.email)).toHaveLength(1);
    const card = cards(ADA.email)[0]!.card!;
    expect(requests.resolve(`inbox-${ADA.email}`, card.requestId!, "answer", "Allow")).toMatchObject({ status: 200, body: { outcome: "allowed" } });
    expect(writes).toEqual([{ everyone: "none", people: { [BOB.email]: "chat" } }]);
    // Settings → Activity: who allowed whom, on which bot, and the access it now has.
    expect(audited).toEqual([{ by: ADA.email, row: expect.objectContaining({ category: "visibility", action: "access.allow", target: { kind: "bot", id: "ledger", name: "Ledger" }, after: { access: { everyone: "none", people: { [BOB.email]: "chat" } }, asked: BOB.email } }) }]);
    expect(cards(OLIVE.email)[0]!.card).toMatchObject({ answered: "answer", answeredText: "Allow" });
    expect(touched, "both inboxes list it as answered").toEqual([`inbox-${ADA.email}`, `inbox-${OLIVE.email}`]);
    expect(requests.resolve(`inbox-${OLIVE.email}`, cards(OLIVE.email)[0]!.card!.requestId!, "answer", "Allow")?.status).toBe(409);
  });

  it("asks the owner alone while they are on the team, and Not now gives nothing", async () => {
    const { requests, ask, cards, writes, audited } = fixture({ reportsTo: OLIVE.email });
    expect(await ask(BOB.email)).toMatchObject({ status: 201, body: { asked: [{ email: OLIVE.email }] } });
    expect(cards(ADA.email)).toEqual([]);
    expect(requests.resolve(`inbox-${OLIVE.email}`, cards(OLIVE.email)[0]!.card!.requestId!, "answer", "Not now")).toMatchObject({ body: { outcome: "declined" } });
    expect(writes).toEqual([]);
    expect(audited).toEqual([{ by: OLIVE.email, row: expect.objectContaining({ action: "access.decline", after: { asked: BOB.email } }) }]);
    expect(requests.resolve(`inbox-${OLIVE.email}`, "some-other-card", "answer", "Allow")).toBeNull();
  });

  it("tells the one who asked who it waits on, until it is answered", async () => {
    const { requests, ask, cards, changed } = fixture({ reportsTo: OLIVE.email });
    expect(requests.waitingOn("ledger", key(BOB.email))).toEqual([]);
    await ask(BOB.email);
    expect(requests.waitingOn("ledger", key(BOB.email))).toEqual(["Olive"]);
    expect(requests.waitingOn("ledger", key(ADA.email)), "nobody else").toEqual([]);
    expect(changed, "their open pages are told").toEqual(["ledger"]);
    requests.resolve(`inbox-${OLIVE.email}`, cards(OLIVE.email)[0]!.card!.requestId!, "answer", "Not now");
    expect(requests.waitingOn("ledger", key(BOB.email))).toEqual([]);
    expect(changed).toEqual(["ledger", "ledger"]);
  });

  it("records the access as it stands when the asker already got more than chat before the Allow", async () => {
    const { requests, ask, cards, writes, audited, record } = fixture({ reportsTo: OLIVE.email });
    await ask(BOB.email);
    const card = cards(OLIVE.email)[0]!.card!;
    const raised = { everyone: "none" as const, people: { [BOB.email]: "edit" as const } };
    record.access = raised;
    expect(requests.resolve(`inbox-${OLIVE.email}`, card.requestId!, "answer", "Allow")?.status).toBe(200);
    expect(writes).toEqual([]);
    expect(audited[0]!.row.after).toEqual({ access: raised, asked: BOB.email });
  });

  it("refuses an ask from someone who can already chat", async () => {
    const { ask } = fixture({});
    expect((await ask(ADA.email)).status).toBe(409);
  });
});
