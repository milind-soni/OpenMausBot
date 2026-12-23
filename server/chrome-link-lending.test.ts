import { describe, expect, it } from "vitest";

import { chromeLinkAllowed, chromeLinkLends, linkLendingRefusal, type ChromeLinkFacts, type CloudLendingTurn } from "./cloud-lending.ts";
import { environmentDescriptor } from "./environment.ts";

const PERSON = "p_person", OTHER = "p_other";
const generations = new Set(["g1"]);
const said = (id: string, person?: string, extra: Record<string, unknown> = {}) => ({ id, role: "user", ...(person ? { sender: { id: person } } : {}), ...extra });
const reply = (id: string) => ({ id, role: "bot" });
const turn = (overrides: Partial<CloudLendingTurn> = {}): CloudLendingTurn => ({
  request: { messageId: "m1", generations }, generation: "g1", thread: [said("m1", PERSON), reply("r1")],
  ownerPerson: (person) => person === PERSON,
  cardAnswerer: (card) => (card.answeredBy?.kind === "session" ? card.answeredBy.person : undefined),
  routineRun: () => null, ...overrides,
});
const routine = (ownerAuthored: boolean) => () => ({ triggerSource: "schedule" as const, ownerStarted: false, ownerAuthored });

describe("who may use the person's Chrome through MausBot: the rule every lent computer has", () => {
  it("their own line in a conversation nobody else wrote in may", () => {
    expect(linkLendingRefusal("lends", turn())).toBeNull();
  });

  it("a team Cloud or a hosted workspace never lends it, whoever asks", () => {
    expect(linkLendingRefusal("team", turn())).toBe("not-here");
    expect(linkLendingRefusal("hosted", turn())).toBe("not-here");
  });

  it("a turn the place can't place is unproven", () => {
    expect(linkLendingRefusal("lends", null)).toBe("unproven");
    expect(linkLendingRefusal("lends", turn({ generation: "g-old" }))).toBe("unproven");
  });

  it("a routine someone else wrote or edited may not; one the person wrote may", () => {
    const run = { request: { messageId: "m1", generations, automation: "schedule" as const }, thread: [said("m1"), reply("r1")] };
    expect(linkLendingRefusal("lends", turn({ ...run, routineRun: routine(true) }))).toBeNull();
    expect(linkLendingRefusal("lends", turn({ ...run, routineRun: routine(false) }))).not.toBeNull();
  });

  it("a room where someone else wrote, before or after, may not", () => {
    expect(linkLendingRefusal("lends", turn({ thread: [said("o1", OTHER), reply("r0"), said("m1", PERSON)] }))).toBe("someone-else");
    expect(linkLendingRefusal("lends", turn({ thread: [said("m1", PERSON), said("o2", OTHER, { steered: true })] }))).not.toBeNull();
    expect(linkLendingRefusal("lends", turn({ thread: [said("m1", OTHER)] }))).toBe("not-owner");
  });

  it("work handed on from a turn that could use it may; an unrecorded hop or another person's hand-off may not", () => {
    const handed = (origin: Record<string, unknown>) => turn({ thread: [reply("brief")], request: { generations, origin: origin as never } });
    expect(linkLendingRefusal("lends", handed({ kind: "user", request: "Book it", person: PERSON, lends: true }))).toBeNull();
    expect(linkLendingRefusal("lends", handed({ kind: "user", request: "Book it", person: PERSON }))).toBe("unproven");
    expect(linkLendingRefusal("lends", handed({ kind: "user", request: "Book it", person: OTHER, lends: true }))).toBe("unproven");
    expect(linkLendingRefusal("lends", handed({ kind: "outside" }))).toBe("unproven");
  });
});

describe("which places lend Chrome, and to which sessions", () => {
  const place = (facts: Partial<ChromeLinkFacts>): ChromeLinkFacts => ({ place: "lends", desktop: false, personalCloud: false, oneOwner: false, sharedComputers: false, ...facts });
  const owner = { admin: true, ownLender: true }, member = { admin: false, ownLender: false };

  it("This computer lends to its owner; another person only while shared computers are on", () => {
    expect(chromeLinkAllowed(place({ desktop: true }), owner)).toBe(true);
    expect(chromeLinkAllowed(place({ desktop: true }), member)).toBe(false);
    expect(chromeLinkAllowed(place({ desktop: true, sharedComputers: true }), member)).toBe(true);
  });

  it("a server with other members and shared computers off lends to nobody", () => {
    const shared = place({});
    expect(chromeLinkLends(shared)).toBe(false);
    expect(chromeLinkAllowed(shared, owner)).toBe(false);
    expect(chromeLinkAllowed(shared, member)).toBe(false);
    expect(chromeLinkAllowed(place({ sharedComputers: true }), member)).toBe(true);
    expect(chromeLinkAllowed(place({ oneOwner: true }), owner)).toBe(true);
  });

  it("the person's own Cloud lends only to its owner's sessions", () => {
    expect(chromeLinkAllowed(place({ personalCloud: true }), owner)).toBe(true);
    expect(chromeLinkAllowed(place({ personalCloud: true, sharedComputers: true }), member)).toBe(false);
  });

  it("a team Cloud or a hosted workspace lends to nobody, even its admin with shared computers on", () => {
    for (const where of ["team", "hosted"] as const) {
      expect(chromeLinkLends(place({ place: where, desktop: true, sharedComputers: true, oneOwner: true }))).toBe(false);
      expect(chromeLinkAllowed(place({ place: where, sharedComputers: true }), owner)).toBe(false);
    }
  });

  it("the probe offers the link only where it can open", () => {
    const descriptor = (input: Partial<Parameters<typeof environmentDescriptor>[0]>) => environmentDescriptor({ environmentId: "env_1", desktopManaged: false, label: "Here", ...input });
    expect(descriptor({ link: true }).capabilities?.extension?.link).toBe(true);
    expect(descriptor({ link: true, cloudTeam: true }).capabilities?.extension?.link).not.toBe(true);
    expect(descriptor({ link: true, hostedApp: true }).capabilities?.extension?.link).not.toBe(true);
  });
});

describe("the Chrome link host: who may link, and links that no longer may", () => {
  const MBX = "mbx_" + "A".repeat(22);
  type Session = import("./sessions.ts").SessionRecord;
  const session = (over: Partial<Session>): Session => ({ id: "s1", tokenHash: "x".repeat(64), label: "MausBot (Chrome)", scopes: ["admin", "client"], createdAt: 0, lastSeenAt: 0, expiresAt: 1e15, ...over } as Session);
  async function host(place: { desktop?: boolean; oneOwner?: boolean; shared?: boolean }) {
    const { createChromeLinkHost } = await import("./host/chrome-link.ts");
    let shared = place.shared === true;
    const made = createChromeLinkHost({
      place: { team: false, hosted: false, desktop: place.desktop === true, personalCloud: false, cloudHome: false, cloudHomeLender: "cloud-home" },
      placeVersion: "1.0.0", environmentId: "env", extensionOrigins: () => new Set(), ownServer: () => (place.oneOwner ? { admin: null } : null), sharedComputers: () => shared,
      sessions: { isLive: () => true, record: () => null, list: () => [], issueTicket: () => ({ ticket: "t", expiresAt: 0 }), onSessionRevoked: () => () => undefined } as never,
      store: { messagesFor: () => [], bot: () => undefined }, routines: () => [], routineAuthored: () => false, cloudLendingTurn: () => turn(), cloudLendingRefusal: () => null, cloudLendingRefusalForBot: () => null,
      cloudCardAnswerer: () => undefined, ownWindowLine: () => false, typingSession: () => undefined, typingComputer: () => null, downloadStopped: () => undefined, changed: () => undefined,
    });
    return { ...made, sharedOff: () => { shared = false; } };
  }

  it("lets This computer's owner's MausBot link even once guests can sign in, and no guest", async () => {
    const desktop = await host({ desktop: true, oneOwner: false });
    try {
      expect(desktop.mayLinkChrome(session({ installation: MBX })), "the desktop card's session: its owner").toBe(true);
      expect(desktop.mayLinkChrome(session({ installation: MBX, email: "guest@example.com", scopes: ["client"] })), "a guest's").toBe(false);
      expect(desktop.mayLinkChrome(session({ installation: MBX, audience: "guest" })), "a guest audience").toBe(false);
    } finally { desktop.links.close(); }
  });

  it("stops letting a server's member link once shared computers are turned off", async () => {
    const server = await host({ shared: true });
    try {
      const member = session({ installation: MBX, email: "m@example.com", scopes: ["client"] });
      expect(server.mayLinkChrome(member)).toBe(true);
      server.sharedOff();
      expect(server.mayLinkChrome(member)).toBe(false);
      expect(server.placeLendsChrome(), "nor does the server lend Chrome at all").toBe(false);
    } finally { server.links.close(); }
  });
});
