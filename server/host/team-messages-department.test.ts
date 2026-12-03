import { afterEach, describe, expect, it } from "vitest";
import { ADA, BEN, CLEO, teamInbox } from "../testing/team-inbox-fixture.ts";

const fixtures: Array<ReturnType<typeof teamInbox>> = [];
const fixture = (options: Parameters<typeof teamInbox>[0] = {}) => {
  const made = teamInbox(options);
  fixtures.push(made);
  return made;
};
afterEach(() => {
  for (const made of fixtures.splice(0)) made.close();
});

describe("@department people notifications", () => {
  it("notifies people in the tagged department who can see the room, excluding the writer, and dedupes with @person", () => {
    const f = fixture({
      departmentMembers: {
        Sales: [{ email: CLEO.email }, { email: BEN.email }],
      },
    });
    f.said("room-thread", "@Sales can we confirm the Q4 forecast?", CLEO);
    const benInbox = f.inboxOf(BEN);
    const rows = f.lines(benInbox.threadId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toContain("@Sales");
    expect(f.notified).toEqual([
      expect.objectContaining({ title: "Cleo mentioned @Sales in Launch" }),
    ]);

    // Tagging both @Ben and @Sales only delivers one inbox entry to Ben.
    f.notified.length = 0;
    f.said("room-thread", "@Ben @Sales please double-check", CLEO);
    expect(f.lines(benInbox.threadId)).toHaveLength(2);
    expect(f.notified).toHaveLength(1);
  });

  it("never leaks @department mentions from a private thread to a department member who cannot see it", () => {
    const f = fixture({
      departmentMembers: {
        Sales: [{ email: BEN.email }, { email: ADA.email }],
      },
    });
    f.said("cleo-private", "@Sales secret note", CLEO);
    expect(f.notified).toEqual([]);
  });

  it("never delivers @person or @department excerpts out of a confined thread", () => {
    const f = fixture({
      confined: ["room-thread"],
      departmentMembers: {
        Sales: [{ email: BEN.email }, { email: ADA.email }],
      },
    });
    f.said("room-thread", "@Ben @Sales confidential board notes", CLEO);
    expect(f.notified).toEqual([]);
    expect(f.lines(f.inboxOf(BEN).threadId)).toEqual([]);
  });

  it("lets multi-word department names beat a shorter teammate first-name tag", () => {
    const f = fixture({
      departmentMembers: {
        "Ben Operations": [{ email: ADA.email }],
      },
    });
    // Cleo tags @Ben Operations in a thread Ben cannot see; Ben must not receive a direct-mention excerpt.
    f.said("cleo-private", "@Ben Operations please check this private draft", CLEO);
    expect(f.notified).toEqual([]);
    expect(f.lines(f.inboxOf(BEN).threadId)).toEqual([]);
  });
});
