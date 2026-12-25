import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import * as mdb from "../message-db.ts";
import { flushLaterSaves } from "../save-batch.ts";
import { Store } from "../store.ts";
import { ADA, BEN, CLEO, key, session, teamInbox } from "../testing/team-inbox-fixture.ts";
import { createTeamMessages } from "./team-messages.ts";

const fixtures: Array<ReturnType<typeof teamInbox>> = [];
const fixture = (options: Parameters<typeof teamInbox>[0] = {}) => { const made = teamInbox(options); fixtures.push(made); return made; };
afterEach(() => { for (const made of fixtures.splice(0)) made.close(); });

describe("an answer from the inbox to a mention in a room thread", () => {
  it("posts in that thread as the person's own line, quoting the mention, and still tells whoever wrote", () => {
    const f = fixture();
    const mention = f.said("room-thread", "@Ben can Engineering ship this by Friday?", CLEO);
    const inbox = f.inboxOf(BEN);
    const row = f.team.view(session(BEN.email))!.rows[0]!;
    expect(row).toMatchObject({ reason: "mentioned", replies: true, replyIn: "Pricing page" });
    expect(row.replyPrivate).toBeUndefined();

    expect(f.team.replyIn(session(BEN.email), inbox.threadId, row.id, "Yes, Thursday evening.", {})?.status).toBe(202);
    expect(f.lines("room-thread").at(-1)).toMatchObject({ role: "user", kind: "text", text: "Yes, Thursday evening.", replyToId: mention.id, sender: { name: "Ben", id: key(BEN.email) } });
    expect(f.unread).toContain("room");
    const cleos = f.inboxOf(CLEO);
    expect(f.lines(cleos.threadId).at(-1)).toMatchObject({ text: "Yes, Thursday evening.", inbox: { reason: "replied" } });
    expect(f.team.view(session(BEN.email))!.rows.find((one) => one.id === row.id)).toMatchObject({ tab: "done", answers: [expect.objectContaining({ by: "person" })] });
    expect(f.continued, "a person's line posted from the inbox starts no bot").toEqual([]);
  });

  it("stays private, and says so, for someone who may only view the thread", () => {
    const f = fixture({ viewOnly: [BEN.email] });
    f.said("room-thread", "@Ben thoughts?", CLEO);
    const inbox = f.inboxOf(BEN);
    const row = f.team.view(session(BEN.email))!.rows[0]!;
    expect(row).toMatchObject({ replyPrivate: true });
    expect(row.replyIn).toBeUndefined();
    const before = f.lines("room-thread").length;
    f.team.replyIn(session(BEN.email), inbox.threadId, row.id, "Looks fine.", {});
    expect(f.lines("room-thread")).toHaveLength(before);
    expect(f.lines(f.inboxOf(CLEO).threadId).at(-1)).toMatchObject({ text: "Looks fine.", inbox: { reason: "replied" } });
  });

  it("never posts in the thread words a bot passed on for the person", () => {
    const f = fixture();
    f.said("room-thread", "@Ben can you look tonight?", CLEO);
    const inbox = f.inboxOf(BEN);
    const before = f.lines("room-thread").length;
    expect(f.team.pass("bens-chief", inbox.threadId, "Cleo", "Ben says he will look tonight.").status).toBe(200);
    expect(f.lines("room-thread"), "nothing under Ben's name he did not write").toHaveLength(before);
    expect(f.lines(f.inboxOf(CLEO).threadId).at(-1)).toMatchObject({ text: "Ben says he will look tonight.", inbox: { reason: "replied" } });
  });

  it("says nothing about where it goes for a line that came from no room", () => {
    const f = fixture();
    f.team.pass("scout", "cleo-private", "Ben", "Can you review the deck?");
    const row = f.team.view(session(BEN.email))!.rows[0]!;
    expect(row.replyIn).toBeUndefined();
    expect(row.replyPrivate).toBeUndefined();
  });
});

describe("a room thread's owner and its close", () => {
  const owner = (who: { email: string; name: string }) => ({ id: key(who.email), name: who.name, email: who.email });

  it("offers as owners only the people who can see the thread", () => {
    const f = fixture({ roomPeople: [CLEO.email] });
    expect(f.team.ownerChoices("room-thread").map((one) => one.email).sort()).toEqual([ADA.email, CLEO.email]);
  });

  it("tells the new owner, and the one they replace, but never whoever made the change", () => {
    const f = fixture();
    f.said("room-thread", "Let's launch the pricing page", CLEO);
    f.team.threadChanged({ name: "Cleo", id: key(CLEO.email) }, "room-thread", {}, { owner: owner(BEN) });
    const bens = f.inboxOf(BEN);
    expect(f.lines(bens.threadId).at(-1)).toMatchObject({ text: "You own \"Pricing page\": Cleo made you its owner.", inbox: { from: { name: "Cleo" }, origin: { threadId: "room-thread", groupId: "room" } } });
    f.team.threadChanged({ name: "Cleo", id: key(CLEO.email) }, "room-thread", { owner: owner(BEN) }, { owner: owner(ADA) });
    expect(f.lines(bens.threadId).at(-1)!.text).toBe("Cleo made Ada the owner of \"Pricing page\" instead of you.");
    expect(f.team.view(session(CLEO.email))?.rows ?? [], "Cleo did it herself").toEqual([]);
  });

  it("tells whoever started the thread and its owner when it closes", () => {
    const f = fixture();
    f.said("room-thread", "Contoso's invoices are wrong", BEN);
    f.team.threadChanged({ name: "Cleo", id: key(CLEO.email) }, "room-thread", { owner: owner(ADA) }, { owner: owner(ADA), closedAt: 5 });
    expect(f.lines(f.inboxOf(BEN).threadId).at(-1)!.text).toBe("Cleo closed \"Pricing page\".");
    expect(f.notified.map((one) => [one.forPerson, one.title])).toContainEqual([key(ADA.email), "Cleo closed \"Pricing page\"."]);
  });

  it("links the newest room message without hydrating a cold room transcript", () => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    try {
      const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
      const store = new Store(selection);
      const scout = store.createBot({ name: "Scout" }, { seedMessages: false });
      const benChief = store.createBot({ name: "Ben's Chief" }, { seedMessages: false });
      const room = store.createGroup("Pricing page", [scout.id]);
      store.appendMessage(room.threadId, { role: "user", kind: "text", text: "First note" });
      const latest = store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Latest note" });
      flushLaterSaves();

      const cold = new Store(selection);
      cold.bot(benChief.id)!.chiefOfStaff = true;
      cold.bot(benChief.id)!.reportsTo = BEN.email;
      const delivered: Array<{ messageId?: string; text: string }> = [];
      const starters = new Map<string, string>([[room.threadId, key(BEN.email)]]);
      const team = createTeamMessages({
        team: { id: "team-acme", name: "Acme" },
        dataDir: DATA_DIR,
        store: cold,
        people: { everyone: () => [CLEO, BEN].map((one) => ({ email: one.email, role: one.role, firstSeenAt: 1, lastSeenAt: 1 })) },
        personName: (person) => [CLEO, BEN].find((one) => key(one.email) === person)?.name,
        audienceOf: () => "team",
        starters: { get: (threadId) => starters.get(threadId), set: (threadId, person) => { starters.set(threadId, person); } },
        sees: () => ({ bot: () => true, thread: () => true, level: () => "chat" }),
        notify: () => {},
        inbox: {
          askedPerson: () => null,
          continueTurn: () => {},
          delivered: (item, delivery) => { delivered.push({ messageId: delivery.origin?.messageId ?? item.origin?.messageId, text: item.text }); },
        },
      });

      const read = vi.spyOn(mdb, "readThread");
      try {
        team.threadChanged({ name: "Cleo", id: key(CLEO.email) }, room.threadId, {}, { owner: owner(BEN) });
        team.threadChanged({ name: "Cleo", id: key(CLEO.email) }, room.threadId, { owner: owner(BEN) }, { owner: owner(BEN), closedAt: 5 });
        expect(read.mock.calls.map(([threadId]) => threadId)).not.toContain(room.threadId);
        expect(delivered).toEqual([
          { messageId: latest.id, text: "You own \"New task\": Cleo made you its owner." },
          { messageId: latest.id, text: "Cleo closed \"New task\"." },
        ]);
      } finally {
        read.mockRestore();
      }
    } finally {
      mdb.closeMessageDb();
      rmSync(DATA_DIR, { recursive: true, force: true });
    }
  });
});
