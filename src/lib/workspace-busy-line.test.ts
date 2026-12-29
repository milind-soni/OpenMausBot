import { describe, expect, it } from "vitest";
import type { WorkspaceBusyReason } from "../../shared/workspace-backup";
import { busyLine, type BusyRoster } from "./workspace-busy-line";

const roster: BusyRoster = {
  bots: new Map([["vic", "Vic"], ["eric", "Eric"], ["mike", "Mike"], ["ada", "Ada"], ["bo", "Bo"], ["cy", "Cy"]]),
  groups: new Map([["launch", "Launch"]]),
};
const turn = (botId: string, waitingOnPerson = false): WorkspaceBusyReason => ({ kind: "turn", botId, waitingOnPerson });

describe("the line saying what a backup waits for", () => {
  it("names one, two and many working bots, at most three then how many more", () => {
    expect(busyLine([turn("vic")], roster, true)).toBe("Waiting for Vic to finish.");
    expect(busyLine([turn("vic"), turn("eric")], roster, true)).toBe("Waiting for Vic and Eric to finish.");
    expect(busyLine([turn("vic"), turn("eric"), turn("mike")], roster, true)).toBe("Waiting for Vic, Eric, and Mike to finish.");
    expect(busyLine([turn("vic"), turn("eric"), turn("mike"), turn("ada"), turn("bo")], roster, true)).toBe("Waiting for Vic, Eric, Mike, and 2 more to finish.");
  });

  it("tells bots waiting for an answer from bots still working", () => {
    expect(busyLine([turn("vic"), turn("eric", true), turn("mike", true)], roster, true)).toBe("Waiting for Vic to finish, and for your answer to Eric and Mike.");
    expect(busyLine([turn("eric", true)], roster, true)).toBe("Waiting for your answer to Eric.");
    // A place several people use: the question may be someone else's.
    expect(busyLine([turn("vic"), turn("eric", true)], roster, false)).toBe("Waiting for Vic to finish, and for someone to answer Eric.");
    expect(busyLine([turn("eric", true)], roster, false)).toBe("Waiting for someone to answer Eric.");
  });

  it("names a bot once, whatever else it holds, and names working groups", () => {
    expect(busyLine([turn("vic"), { kind: "automation", botId: "vic" }, { kind: "computer", botId: "vic" }, { kind: "computer", botId: "eric" }, { kind: "group", groupId: "launch" }], roster, true))
      .toBe("Waiting for Vic, Eric, and Launch to finish.");
    // Waiting for an answer, it is named only there.
    expect(busyLine([turn("eric", true), { kind: "automation", botId: "eric" }], roster, true)).toBe("Waiting for your answer to Eric.");
  });

  it("counts what the person may not see instead of naming it", () => {
    expect(busyLine([{ kind: "unseen", count: 1 }], roster, true)).toBe("Waiting for a bot to finish.");
    expect(busyLine([{ kind: "unseen", count: 3 }], roster, true)).toBe("Waiting for 3 bots to finish.");
    expect(busyLine([turn("vic"), { kind: "unseen", count: 2 }], roster, true)).toBe("Waiting for Vic and 2 more to finish.");
    // An id the page has no name for (a bot the sidebar doesn't show) is counted too.
    expect(busyLine([turn("not-listed"), turn("vic")], roster, true)).toBe("Waiting for Vic and 1 more to finish.");
    expect(busyLine([turn("not-listed", true)], roster, true)).toBe("Waiting for your answer to a bot.");
    expect(busyLine([turn("vic"), turn("eric"), turn("mike"), turn("ada"), { kind: "unseen", count: 2 }], roster, true)).toBe("Waiting for Vic, Eric, Mike, and 3 more to finish.");
  });

  it("says background work only when nothing else is named, and nothing when nothing waits", () => {
    expect(busyLine([{ kind: "background" }], roster, true)).toBe("Finishing background work. Try again in a moment.");
    expect(busyLine([{ kind: "signIn" }, { kind: "background" }], roster, true)).toBe("Waiting for a sign-in to finish.");
    expect(busyLine([{ kind: "teamComputer" }, { kind: "background" }], roster, true)).toBe("Waiting for a department desktop to be free.");
    expect(busyLine([turn("vic"), { kind: "signIn" }, { kind: "background" }], roster, true)).toBe("Waiting for Vic to finish.");
    expect(busyLine([], roster, true)).toBeNull();
  });
});
