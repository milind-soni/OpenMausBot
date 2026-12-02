import { afterEach, describe, expect, it } from "vitest";

import { BEN, CLEO, key, session, teamInbox } from "../testing/team-inbox-fixture.ts";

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

  it("says nothing about where it goes for a line that came from no room", () => {
    const f = fixture();
    f.team.pass("scout", "cleo-private", "Ben", "Can you review the deck?");
    const row = f.team.view(session(BEN.email))!.rows[0]!;
    expect(row.replyIn).toBeUndefined();
    expect(row.replyPrivate).toBeUndefined();
  });
});
