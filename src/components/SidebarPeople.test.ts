import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initialState, StoreContext, type AppState, type Bot, type Message } from "@/state/store";
import { needsYouVersion, retryTeamPeople, setTeamPeople, type TeamPeople } from "@/state/team-people";

import { InboxAnswers, InboxCaption, RelayLabel, SharedLine } from "./InboxLine";
import { inboxBotOf, peopleInOrder, SidebarPeople } from "./SidebarPeople";
import { pendingApprovals, PendingApprovalPanel } from "./PendingApproval";

const CLEO = { email: "cleo@acme.test", name: "Cleo", role: "owner" };
const BEN = { email: "ben@acme.test", name: "Ben", role: "member", you: true as const };
const asBen: TeamPeople = { people: [CLEO, BEN], me: BEN, admin: false, needsYou: [] };

const bot = (overrides: Partial<Bot> = {}): Bot => ({
  id: "scout", threadId: "scout-main", name: "Scout", title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "claude", model: "test" }, messages: [], ...overrides,
});
const render = (child: ReturnType<typeof createElement>, state: Partial<AppState> = {}) => renderToStaticMarkup(createElement(StoreContext.Provider,
  { value: { state: { ...initialState, ...state } as AppState, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, child));
const line = (inbox: Message["inbox"], extra: Partial<Message> = {}): Message => ({ id: "m1", role: "bot", kind: "text", text: "The launch moved.", at: 1, inbox, ...extra } as Message);

afterEach(() => setTeamPeople(null));

describe("the team's people in the sidebar", () => {
  it("shows everyone as a row of faces, you first, and says what a click does", () => {
    setTeamPeople(asBen);
    const markup = render(createElement(SidebarPeople, { compact: false }));
    expect(markup).toContain('aria-label="People"');
    expect(markup.indexOf("ben@acme.test")).toBeLessThan(markup.indexOf("cleo@acme.test"));
    expect(markup).toMatch(/aria-label="Your inbox: everything sent to you"[^>]*data-person="ben@acme.test"/);
    expect(markup).toMatch(/aria-label="Write to Cleo"[^>]*data-person="cleo@acme.test"/);
  });

  it("is faces only: no row per person that reads as a chat with them, and no heading", () => {
    setTeamPeople(asBen);
    const markup = render(createElement(SidebarPeople, { compact: false }));
    expect(markup).not.toContain(">People<");
    expect(markup).not.toContain(">Cleo<");
    expect(markup).not.toMatch(/>Ben[^<]*</);
    expect(markup).toContain("flex-wrap");
  });

  it("shows nothing off a team, or for a team of one", () => {
    expect(render(createElement(SidebarPeople, { compact: false }))).toBe("");
    setTeamPeople({ ...asBen, people: [BEN] });
    expect(render(createElement(SidebarPeople, { compact: false }))).toBe("");
  });

  it("gives a team's admins Invite people under People, opening the invite box on the team's People page, named in full while they are alone", () => {
    const team = { id: "team-acme", name: "Acme", cloudPage: "https://cloud.example.test/cloud" };
    const config = { team } as AppState["config"];
    const invite = 'href="https://cloud.example.test/cloud/team/team-acme/people?do=invite"';
    setTeamPeople({ ...asBen, admin: true });
    const listed = render(createElement(SidebarPeople, { compact: false }), { config });
    expect(listed).toContain(invite);
    expect(listed).toContain('aria-label="Invite people" title="Invite people"');
    expect(listed.indexOf("cleo@acme.test")).toBeLessThan(listed.indexOf(invite));
    expect(listed, "among faces, an icon with its tooltip").not.toContain(">Invite people</span>");
    setTeamPeople({ ...asBen, people: [BEN], admin: true });
    const alone = render(createElement(SidebarPeople, { compact: false }), { config });
    expect(alone).toContain('aria-label="People"');
    expect(alone).toContain(invite);
    expect(alone, "alone, its name shows beside it").toContain(">Invite people</span>");
    const rail = render(createElement(SidebarPeople, { compact: true }), { config });
    expect(rail).toContain(invite);
    expect(rail).toContain('aria-label="Invite people" title="Invite people"');
  });

  it("offers Invite people to nobody else, and not where no Cloud page runs the team", () => {
    const config = { team: { id: "team-acme", name: "Acme", cloudPage: "https://cloud.example.test/cloud" } } as AppState["config"];
    setTeamPeople(asBen);
    expect(render(createElement(SidebarPeople, { compact: false }), { config })).not.toContain("Invite people");
    setTeamPeople({ ...asBen, people: [BEN] });
    expect(render(createElement(SidebarPeople, { compact: false }), { config })).toBe("");
    setTeamPeople({ ...asBen, admin: true });
    expect(render(createElement(SidebarPeople, { compact: false }), { config: { team: { id: "team-acme", name: "Acme" } } as AppState["config"] })).not.toContain("Invite people");
  });

  it("counts the asks waiting on you on your inbox row, and shows no count when none wait", () => {
    setTeamPeople(asBen);
    const inbox = (openAsks?: number) => bot({ id: "mc", name: "Ben's Chief", chiefOfStaff: true, reportsTo: BEN.email,
      tasks: [{ threadId: "inbox", title: "Inbox", createdAt: 1, inbox: true, ...(openAsks ? { openAsks } : {}) }] });
    const waiting = render(createElement(SidebarPeople, { compact: false }), { bots: [inbox(2)] });
    expect(waiting).toMatch(/aria-label="Your inbox: waiting on you, 2"[^>]*data-person="ben@acme.test"/);
    expect(waiting).toMatch(/data-inbox-waiting="2"[^>]*>2<\/span>/);
    expect(render(createElement(SidebarPeople, { compact: true }), { bots: [inbox(2)] }), "on the rail too").toContain('data-inbox-waiting="2"');
    const none = render(createElement(SidebarPeople, { compact: false }), { bots: [inbox()] });
    expect(none).toContain('aria-label="Your inbox: everything sent to you"');
    expect(none).not.toContain("data-inbox-waiting");
  });

  it("refreshes Needs you as soon as an ask in the inbox is answered or closed", () => {
    const tasks = (openAsks?: number) => [bot({ id: "mc", tasks: [{ threadId: "inbox", title: "Inbox", createdAt: 1, inbox: true, ...(openAsks ? { openAsks } : {}) }] })];
    expect(needsYouVersion(tasks(1), [], [])).not.toBe(needsYouVersion(tasks(), [], []));
    expect(needsYouVersion(tasks(2), [], [])).toBe(needsYouVersion(tasks(2), [], []));
    expect(needsYouVersion([], [{ tasks: [{ activity: "waiting-on-you" }] }], [])).not.toBe(needsYouVersion([], [{ tasks: [{ activity: "idle" }] }], []));
  });

  it("finds the person's inbox with their own Chief, else their own MausBot", () => {
    const mausbot = bot({ id: "mm", name: "MausBot", defaultBot: { person: BEN.email } });
    const chief = bot({ id: "mc", name: "Ben's Chief", chiefOfStaff: true, reportsTo: BEN.email });
    const cleos = bot({ id: "pc", chiefOfStaff: true, reportsTo: CLEO.email });
    expect(inboxBotOf([mausbot, cleos, chief], BEN.email)?.id).toBe("mc");
    expect(inboxBotOf([mausbot, cleos], BEN.email)?.id).toBe("mm");
    expect(inboxBotOf([cleos], BEN.email)).toBeUndefined();
  });
});

describe("who is here, in the people list", () => {
  const ADA = { email: "ada@acme.test", name: "Ada", role: "member" };
  const config = { team: { id: "team-acme", name: "Acme" } } as AppState["config"];

  it("puts a dot on whoever is here now and lists them after you and before the rest, with no time for the others", () => {
    setTeamPeople({ ...asBen, presence: true, people: [{ ...ADA, here: false }, { ...CLEO, here: true }, { ...BEN, here: true }] });
    const markup = render(createElement(SidebarPeople, { compact: false }), { config });
    expect(markup.indexOf("ben@acme.test")).toBeLessThan(markup.indexOf("cleo@acme.test"));
    expect(markup.indexOf("cleo@acme.test")).toBeLessThan(markup.indexOf("ada@acme.test"));
    expect(markup).toMatch(/aria-label="Write to Cleo. Here now"[^>]*data-person="cleo@acme.test"/);
    expect(markup).toMatch(/aria-label="Write to Ada"[^>]*data-person="ada@acme.test"/);
    expect(markup.match(/data-here-dot/g)).toHaveLength(1);
    expect(peopleInOrder([ADA, CLEO, BEN].map((person) => ({ ...person, here: person === ADA }))).map((person) => person.name)).toEqual(["Ben", "Ada", "Cleo"]);
  });

  it("shows no dot and no time against a server that says nothing about presence", () => {
    setTeamPeople(asBen);
    const markup = render(createElement(SidebarPeople, { compact: false }), { config });
    expect(markup).not.toContain("data-here-dot");
    expect(markup).toContain('aria-label="Write to Cleo"');
  });

  it("says the people are loading, and when they could not be read offers to try again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    try {
      retryTeamPeople();
      expect(render(createElement(SidebarPeople, { compact: false }), { config })).toContain("Loading people…");
      await vi.waitFor(() => expect(render(createElement(SidebarPeople, { compact: false }), { config })).toContain("data-people-retry"));
      const failed = render(createElement(SidebarPeople, { compact: false }), { config });
      expect(failed).toContain("Couldn&#x27;t load people");
      expect(render(createElement(SidebarPeople, { compact: true }), { config }), "nothing on the rail").toBe("");
      expect(render(createElement(SidebarPeople, { compact: false })), "nothing off a team").toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a line in the inbox", () => {
  it("says who it is from, through which bot, and offers the conversation it came from", () => {
    setTeamPeople(asBen);
    const markup = render(createElement(InboxCaption, { botId: "maus", message: line({ kind: "message", from: { name: "Cleo", email: CLEO.email }, via: { botId: "scout", name: "Scout" },
      origin: { botId: "scout", threadId: "scout-main", title: "Scout" }, replies: true }) }));
    expect(markup).toContain('data-inbox-line="message"');
    expect(markup).toContain("From Cleo");
    expect(markup).toContain("· via Scout");
    expect(markup).toMatch(/<button[^>]*aria-label="Open Scout"[^>]*>· in Scout<\/button>/);
    const hidden = render(createElement(InboxCaption, { botId: "maus", message: line({ kind: "message", from: { name: "Cleo", email: CLEO.email }, replies: true }) }));
    expect(hidden).not.toContain("<button");
  });

  it("says a name once in a team's own layout, where the name is the way back", () => {
    setTeamPeople(asBen);
    const config = { team: { id: "acme", name: "Acme", role: "member" }, features: { teamLayout: true } } as unknown as AppState["config"];
    const caption = (inbox: Partial<NonNullable<Message["inbox"]>>) => render(createElement(InboxCaption, { botId: "maus", message: line({ kind: "notice", from: { name: "Launch week", botId: "help" }, ...inbox }) }), { config });
    const from = (title: string) => caption({ origin: { botId: "help", threadId: "launch", title } });
    expect(from("Fixes")).toMatch(/From Launch week<\/span><button[^>]*aria-label="Open Fixes"[^>]*>· in Fixes<\/button>/);
    expect(from("Launch week")).toMatch(/<button[^>]*aria-label="Open Launch week"[^>]*>From Launch week<\/button><\/div>$/);
    const through = caption({ via: { botId: "scout", name: "Scout" }, origin: { botId: "scout", threadId: "scout-main", title: "Scout" } });
    expect(through).toMatch(/<button[^>]*aria-label="Open Scout"[^>]*>· via Scout<\/button>/);
    expect(through).not.toContain("in Scout");
  });

  it("does not say who a line is from when it is the chat's own bot, in a team's own layout", () => {
    const config = { team: { id: "acme", name: "Acme", role: "admin" }, features: { teamLayout: true } } as unknown as AppState["config"];
    const own = createElement(InboxCaption, { botId: "maus", message: line({ kind: "notice", from: { name: "MausBot", botId: "maus" } }) });
    expect(render(own, { config })).toBe("");
    expect(render(own)).toContain("From MausBot");
  });

  it("says that somebody shared a bot in one line, which opens it, without a caption that says both names again", () => {
    setTeamPeople(asBen);
    const config = { team: { id: "acme", name: "Acme", role: "member" }, features: { teamLayout: true } } as unknown as AppState["config"];
    const shared = line({ kind: "notice", reason: "shared", from: { name: "Cleo", email: CLEO.email }, origin: { botId: "scout", threadId: "scout-main", title: "Scout" } },
      { text: "Cleo shared Scout with you." });
    expect(render(createElement(InboxCaption, { botId: "maus", message: shared }), { config })).toBe("");
    expect(render(createElement(InboxCaption, { botId: "maus", message: shared }))).toContain("From Cleo");
    const opens = render(createElement(SharedLine, { message: shared }), { config });
    expect(opens).toMatch(/^<button[^>]*title="Open Scout"[^>]*>/);
    expect(opens).not.toContain('disabled=""');
    expect(opens.match(/Cleo shared Scout with you\./g)).toHaveLength(1);
    const gone = render(createElement(SharedLine, { message: { ...shared, inbox: { ...shared.inbox!, origin: undefined } } }), { config });
    expect(gone).toContain('disabled=""');
    expect(gone).toContain("Cleo shared Scout with you.");
  });

  it("leaves a question's copy, and an approval's while it waits, to the card's own header, which links back", () => {
    setTeamPeople(asBen);
    const ask = { kind: "ask" as const, from: { name: "Ledger", botId: "ledger" }, origin: { botId: "ledger", threadId: "work", title: "Fix" } };
    const message = (card: Partial<NonNullable<Message["card"]>>) => line(ask, { kind: "options",
      card: { title: "", subtitle: "git push", options: [], requestId: "r1", ...card } as Message["card"] });
    const caption = (card: Partial<NonNullable<Message["card"]>>) => render(createElement(InboxCaption, { botId: "maus", message: message(card) }));
    expect(caption({ requestType: "question", options: ["Yes", "No"] })).toBe("");
    expect(caption({ tool: "Bash" })).toBe("");
    expect(caption({ tool: "Bash", answered: "allow" })).toContain("From Ledger");
    expect(caption({ tool: "Bash", expired: true })).toContain("From Ledger");
    const pending = pendingApprovals([message({ tool: "Bash" })])[0]!;
    const dock = render(createElement(PendingApprovalPanel, { pending, count: 1, index: 0, asker: { name: "Ledger", color: "teal" } }));
    expect(dock).toMatch(/<button[^>]*aria-label="Open Fix"[^>]*>· in Fix<\/button>/);
  });

  it("names the sender's assistant on its answer, and shows what yours answered with the way to correct it", () => {
    setTeamPeople(asBen);
    expect(render(createElement(InboxCaption, { botId: "maus", message: line({ kind: "message", from: { name: "Cleo", email: CLEO.email }, assistant: true }) }))).toContain("Cleo&#x27;s assistant");
    const answered = render(createElement(InboxAnswers, { message: line({ kind: "message", from: { name: "Cleo" }, answers: [
      { by: "person", text: "Fine.", at: 1 }, { by: "assistant", text: "Ben is free after 16:00.", at: 2 },
    ] }) }));
    expect(answered).toContain("Your assistant answered");
    expect(answered).toContain("Ben is free after 16:00.");
    expect(answered).not.toContain("Fine.");
    expect(answered).toContain("Reply to correct it.");
    expect(render(createElement(InboxAnswers, { message: line({ kind: "message", from: { name: "Cleo" }, answers: [{ by: "person", text: "Fine.", at: 1 }] }) }))).toBe("");
  });

  it("labels an answer that came back from someone's inbox with who answered", () => {
    setTeamPeople(asBen);
    expect(render(createElement(RelayLabel, { message: line(undefined, { role: "user", relay: { kind: "reply", email: BEN.email, name: "Ben" } }) }))).toContain("Ben replied");
    expect(render(createElement(RelayLabel, { message: line(undefined, { role: "user", relay: { kind: "assistant", email: BEN.email, name: "Ben" } }) }))).toContain("Ben&#x27;s assistant answered");
    expect(render(createElement(RelayLabel, { message: line(undefined, { relay: { kind: "told", email: BEN.email, name: "Ben" } }) }))).toBe("");
  });
});
