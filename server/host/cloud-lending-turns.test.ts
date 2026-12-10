import { describe, expect, it } from "vitest";
import { ONLY_THE_PERSON } from "../cloud-lending.ts";
import { createCloudLendingTurns } from "./cloud-lending-turns.ts";

const OWNER = "p_owner";
const turn = { botId: "b1", threadId: "t1", generation: "g1" };
const own = { id: "m1", role: "user", sender: { id: OWNER } };

function lending({ lines = [own] as Record<string, unknown>[], flagged = false, room = false, team = null as string | null, starter = undefined as string | undefined, openedBy = undefined as object | undefined,
  request = { messageId: "m1", generations: new Set(["g1"]) } as { messageId?: string; generations: Set<string>; origin?: unknown; automation?: string } } = {}) {
  const asked: string[] = [];
  let opened = openedBy;
  const host = createCloudLendingTurns({
    store: {
      groupByThread: () => (room ? { threadId: "t1" } : undefined),
      messagesFor: () => lines,
      botByThread: () => ({ id: "b1" }),
      taskByThread: () => ({ threadId: "t1", ...(opened ? { openedBy: opened } : {}) }),
      setTaskOpenedBy: (_botId: string, _threadId: string, next: object) => { opened = next; return null; },
    } as never,
    cloudHome: true, team,
    directRequest: () => request as never,
    threadStarter: () => starter,
    ownerPerson: (person) => person === OWNER,
    cardAnswerer: () => undefined,
    activeRoutineRun: () => null,
    ownerStartedRun: () => false,
    routineRunIsOwners: () => false,
    memoryChangedBySomeoneElse: (botId) => { asked.push(botId); return flagged; },
    routines: () => null,
    routineAuthors: null,
    lentPlatform: () => "darwin",
  });
  if (room) host.roomTurnStarted("g1", { requestMessageId: "m1", cancelled: false } as never);
  return { host, asked, opened: () => opened };
}

const handedIn = { id: "m1", role: "user", peerAsk: { botId: "b2" } };
const webhookPost = { id: "w1", role: "bot", webhookPost: true };

describe("handing the lent computer on (server/host/cloud-lending-turns.ts)", () => {
  const proven = { kind: "user" as const, request: "Tidy Downloads", person: OWNER, lends: true as const };
  const handedTurn = { messageId: undefined, generations: new Set(["g1"]), origin: proven };
  it("a turn answering the owner's own clean line may hand it on; a card, a guest or a locked bot may not", () => {
    expect(lending().host.handsOnLending(turn)).toBe(true);
    expect(lending({ flagged: true }).host.handsOnLending(turn)).toBe(false);
    expect(lending({ lines: [{ id: "m1", role: "user", sender: { id: "p_guest" } }] }).host.handsOnLending(turn)).toBe(false);
    expect(lending({ lines: [own, { id: "g1", role: "user", sender: { id: "p_guest" } }] }).host.handsOnLending(turn)).toBe(false);
  });
  it("work already handed on that way may hand it on again; a routine's or webhook's run, a room or a Cloud team never can", () => {
    expect(lending({ lines: [{ id: "brief", role: "bot" }], request: handedTurn }).host.handsOnLending(turn)).toBe(true);
    expect(lending({ request: { messageId: "m1", generations: new Set(["g1"]), automation: "schedule" } }).host.handsOnLending(turn)).toBe(false);
    expect(lending({ room: true }).host.handsOnLending(turn)).toBe(false);
    expect(lending({ team: "Acme" }).host.handsOnLending(turn)).toBe(false);
  });
  it("a thread a turn like that opened passes the opened-by-a-bot gate; anyone else's opening still shuts it", async () => {
    const opened = { botId: "b2", name: "Two", at: 1 };
    await expect(lending({ lines: [{ id: "brief", role: "bot" }], request: handedTurn, openedBy: { ...opened, forOwner: true } }).host.cloudLendingRefusal(turn)).resolves.toBeNull();
    await expect(lending({ lines: [{ id: "brief", role: "bot" }], request: handedTurn, openedBy: opened }).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
  });
  it("what a hand-off gets stops at the computer: the owner's phones take the owner's own conversation", async () => {
    const openedBy = { botId: "b2", name: "Two", at: 1, forOwner: true };
    const handed = lending({ lines: [{ id: "brief", role: "bot" }], request: handedTurn, openedBy }).host;
    await expect(handed.cloudLendingRefusal(turn)).resolves.toBeNull();
    await expect(handed.cloudOwnTurnRefusal(turn)).resolves.toBe("unproven");
    await expect(lending().host.cloudOwnTurnRefusal(turn)).resolves.toBeNull();
    await expect(lending({ flagged: true }).host.cloudOwnTurnRefusal(turn)).resolves.toBe("memory-changed");
  });
  it("a hand-in from a turn that couldn't hand it on clears the record for good, and an unproven thread stays unproven", async () => {
    const openedBy = { botId: "b2", name: "Two", at: 1, forOwner: true };
    const world = lending({ lines: [{ id: "brief", role: "bot" }], request: handedTurn, openedBy });
    world.host.handedInUnproven("t1");
    expect(world.opened()).toEqual({ botId: "b2", name: "Two", at: 1 });
    await expect(world.host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    const none = lending({ openedBy: { botId: "b2", name: "Two", at: 1 } });
    none.host.handedInUnproven("t1");
    expect(none.opened()).toEqual({ botId: "b2", name: "Two", at: 1 });
  });
});

describe("what a turn hears when it can't use the lent Mac (server/host/cloud-lending-turns.ts)", () => {
  it("a turn every gate allows hears nothing", async () => {
    const { host } = lending();
    await expect(host.cloudLendingRefusal(turn)).resolves.toBeNull();
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toBeNull();
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toBeNull();
  });
  it("a locked bot's memory is checked even when the conversation is refused already", async () => {
    const { host, asked } = lending({ lines: [handedIn] });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("not-owner");
    expect(asked).toEqual(["b1"]);
  });
  it("the owner's own clean conversation on a locked bot is told only about Memory, never a new conversation", async () => {
    const { host } = lending({ flagged: true });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("memory-changed");
    const notice = await host.cloudLendingRefusalNotice(turn) as string;
    expect(notice).toContain("tap Mark reviewed, then ask again here.");
    expect(notice).not.toMatch(/new conversation|new thread/iu);
  });
  it("with two gates shut it names both steps, in the order that works", async () => {
    const direct = lending({ flagged: true, lines: [handedIn] }).host;
    await expect(direct.cloudLendingRefusal(turn)).resolves.toBe("memory-changed-here");
    await expect(direct.cloudLendingRefusalNotice(turn)).resolves.toContain("tap Mark reviewed, then start a new conversation with this bot and ask there.");
    const webhook = lending({ flagged: true, lines: [own, webhookPost] }).host;
    await expect(webhook.cloudLendingRefusalNotice(turn)).resolves.toContain("tap Mark reviewed, then start a new conversation with this bot and ask there.");
    const room = lending({ flagged: true, room: true, lines: [own, { id: "m2", role: "user", sender: { id: "p_other" } }] }).host;
    await expect(room.cloudLendingRefusalNotice(turn)).resolves.toContain("tap Mark reviewed, then start a new thread in this group chat and ask there.");
    for (const host of [direct, webhook, room]) await expect(host.cloudLendingRefusalNotice(turn)).resolves.not.toMatch(/^Start|\. Start a new/u);
  });
  it("his own line in a webhook's thread is told a webhook posted there, not that someone else wrote", async () => {
    const { host } = lending({ lines: [own, webhookPost] });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toBe("A webhook or a routine you didn't write posted in this conversation, so it can't use your Mac. Start a new conversation with this bot to use it.");
  });
  it("his own line in a conversation a bot opened is refused, and told so; the same judge keeps it out of what feeds memory", async () => {
    const { host } = lending({ openedBy: { botId: "b2", name: "CoS", kind: "work", at: 1 } });
    expect(host.cloudBotOpened("t1")).toBe(true);
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toBe("A bot opened this conversation, so it can't use your Mac. Start a new conversation with this bot to use it.");
    await expect(host.cloudLendingView(turn)).resolves.toBe(false);
    expect(lending().host.cloudBotOpened("t1")).toBe(false);
  });
  it("another person's line still says so", async () => {
    const { host } = lending({ lines: [own, { id: "m2", role: "user", sender: { id: "p_other", name: "Other" } }, webhookPost] });
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toContain("Someone else wrote in this conversation");
  });
  it("a refused call tells the bot to stop; the person's words stay apart", async () => {
    const { host } = lending({ lines: [handedIn] });
    const notice = await host.cloudLendingRefusalNotice(turn) as string;
    expect(notice).not.toContain(ONLY_THE_PERSON);
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toBe(`${notice} ${ONLY_THE_PERSON}`);
    expect(ONLY_THE_PERSON).toMatch(/end your turn/u);
    expect(ONLY_THE_PERSON).toMatch(/a conversation you open yourself/u);
    expect(ONLY_THE_PERSON).toMatch(/another bot/u);
  });
  it("on a team the bots have a computer to use, so nothing tells them to stop", async () => {
    const { host } = lending({ team: "Acme", lines: [handedIn] });
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toBe("Acme's bots never use anyone's own computer; they use Acme's cloud computer.");
  });
});

describe("a card lifts a lock only for the owner's own line (server/host/cloud-lending-turns.ts)", () => {
  function withLifts(lines: Record<string, unknown>[], { flagged = false, allowedAt = -1, declined = false, directRequest = { messageId: "m1", generations: new Set(["g1"]) } as Record<string, unknown>, ownersRun = false, botOpened = false, handed = false } = {}) {
    const raised: unknown[] = [];
    const run = { id: "r1", threadId: "t1", routineId: "rt1", triggerSource: "manual" };
    const host = createCloudLendingTurns({
      store: { groupByThread: () => undefined, messagesFor: () => lines, botByThread: () => ({ id: "b1" }), taskByThread: () => ({ threadId: "t1", ...(ownersRun ? { routineRunId: "r1" } : {}), ...(botOpened ? { openedBy: { botId: "b2", name: "CoS", kind: "work", at: 1 } } : {}) }) } as never,
      cloudHome: true, team: null, directRequest: () => directRequest as never, threadStarter: () => undefined, ownerPerson: (person) => person === OWNER, cardAnswerer: (card) => card.answeredBy?.person,
      activeRoutineRun: () => (ownersRun ? run as never : null), ownerStartedRun: () => ownersRun, routineRunIsOwners: () => ownersRun, memoryChangedBySomeoneElse: () => flagged, routines: () => null, routineAuthors: null, lentPlatform: () => "darwin",
      lifts: () => ({ raise: async (input) => { raised.push(input); return "open" as const; }, declined: () => declined, outsideAllowed: () => (allowedAt < 0 ? null : { index: allowedAt, at: 100 }) }),
      handedSince: (_, since) => { expect(since).toBe(100); return handed; },
    });
    return { host, raised };
  }
  it("his own line on a locked bot raises one for what's shut, and he's told about the card", async () => {
    const { host, raised } = withLifts([own], { flagged: true });
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toBe("This bot's memory was changed in a conversation you didn't write, so it can't use your Mac until you allow it on the card in this chat.");
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toContain("End your turn and say in one line that you're waiting for them");
    expect(raised).toEqual([{ botId: "b1", threadId: "t1", requestMessageId: "m1", memoryChanged: true, outside: false, botOpened: false }]);
  });
  it("his own line in a webhook's thread raises one for that", async () => {
    const { host, raised } = withLifts([own, webhookPost]);
    await host.cloudLendingRefusalForBot(turn);
    expect(raised).toEqual([{ botId: "b1", threadId: "t1", requestMessageId: "m1", memoryChanged: false, outside: true, botOpened: false }]);
  });
  it("a webhook's own run raises none and stays barred, whatever he allowed for his line", async () => {
    const run = { messageId: "m1", generations: new Set(["g1"]), automation: "webhook" };
    const { host, raised } = withLifts([own, webhookPost], { directRequest: run, allowedAt: 1 });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("not-owner");
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toContain("Only the person can change this");
    expect(raised).toEqual([]);
  });
  it("a run of his own routine raises none, even one he started whose line carries his name: only a line he wrote now does", async () => {
    const { host, raised } = withLifts([own], { flagged: true, ownersRun: true, directRequest: { messageId: "m1", generations: new Set(["g1"]), automation: "manual" } });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("memory-changed");
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toContain("tap Mark reviewed, then ask again here.");
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toContain("Only the person can change this");
    expect(raised).toEqual([]);
  });
  it("his own line in a conversation a bot opened raises one for that, and he's told about the card", async () => {
    const { host, raised } = withLifts([own], { botOpened: true });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toBe("A bot opened this conversation, so it can't use your Mac until you allow it on the card in this chat.");
    await host.cloudLendingRefusalForBot(turn);
    expect(raised).toEqual([{ botId: "b1", threadId: "t1", requestMessageId: "m1", memoryChanged: false, outside: true, botOpened: true }]);
  });
  it("once he allowed it, the same judge lets that line through, until a bot hands in more work or a webhook posts", async () => {
    const allowed = { id: "c1", role: "bot", card: { requestId: "q1", answered: "allow", answeredBy: { kind: "session", person: OWNER } } };
    await expect(withLifts([own, allowed], { botOpened: true, allowedAt: 1 }).host.cloudLendingRefusal(turn)).resolves.toBeNull();
    await expect(withLifts([own, allowed], { botOpened: true, allowedAt: 1 }).host.cloudLendingView(turn)).resolves.toBe(true);
    await expect(withLifts([own, allowed], { botOpened: true }).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await expect(withLifts([own, allowed], { botOpened: true, allowedAt: 1, handed: true }).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await expect(withLifts([own, allowed, webhookPost], { botOpened: true, allowedAt: 1 }).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
  });
  it("a conversation a bot opened that another person wrote in, or a line a bot handed into it, raises none", async () => {
    const withOther = withLifts([own, { id: "m2", role: "user", sender: { id: "p_other", name: "Other" } }], { botOpened: true });
    await withOther.host.cloudLendingRefusalForBot(turn);
    expect(withOther.raised).toEqual([]);
    const handedLine = withLifts([handedIn], { botOpened: true });
    await expect(handedLine.host.cloudLendingRefusalForBot(turn)).resolves.toContain("Only the person can change this");
    expect(handedLine.raised).toEqual([]);
  });
  it("a line a bot handed in raises none", async () => {
    const { host, raised } = withLifts([handedIn], { flagged: true });
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toContain("Only the person can change this");
    expect(raised).toEqual([]);
  });
  it("another person's words are never lifted, even on his own line beside a webhook's post", async () => {
    const { host, raised } = withLifts([own, webhookPost, { id: "m2", role: "user", sender: { id: "p_other", name: "Other" } }], { allowedAt: 1 });
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await host.cloudLendingRefusalForBot(turn);
    expect(raised).toEqual([]);
  });
  it("what he allowed lets the same judge through; a post after that, or anyone else's answer, shuts it again", async () => {
    const allowed = { id: "c1", role: "bot", card: { requestId: "q1", answered: "allow", answeredBy: { kind: "session", person: OWNER } } };
    await expect(withLifts([webhookPost, own, allowed], { allowedAt: 2 }).host.cloudLendingRefusal(turn)).resolves.toBeNull();
    await expect(withLifts([webhookPost, own, allowed]).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    await expect(withLifts([webhookPost, own, allowed, webhookPost], { allowedAt: 2 }).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
    const notHis = { id: "c1", role: "bot", card: { requestId: "q1", answered: "allow", answeredBy: { kind: "session", person: "p_other" } } };
    await expect(withLifts([webhookPost, own, notHis], { allowedAt: 2 }).host.cloudLendingRefusal(turn)).resolves.toBe("someone-else");
  });
  it("after Not now the card isn't raised again for that line, and the settings way is named", async () => {
    const { host, raised } = withLifts([own], { flagged: true, declined: true });
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toContain("tap Mark reviewed, then ask again here.");
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toContain("Only the person can change this");
    expect(raised).toEqual([]);
  });
  it("what's let through for the Mac still reads only the owner's conversations", async () => {
    const allowed = { id: "c1", role: "bot", card: { requestId: "q1", answered: "allow", answeredBy: { kind: "session", person: OWNER } } };
    await expect(withLifts([webhookPost, own, allowed], { allowedAt: 2 }).host.cloudLendingView(turn)).resolves.toBe(true);
    await expect(withLifts([webhookPost, own, allowed]).host.cloudLendingView(turn)).resolves.toBe(false);
  });
});

describe("a routine someone else changed (email 1a1bca40)", () => {
  const routinePrompt = { id: "m1", role: "user", automation: { routineId: "r1" } };
  function routineRun({ trigger = "schedule" as "schedule" | "manual" | "webhook" | "startup", ownerStarted = false, ownerAuthored = false, flagged = false, refused = [] as unknown[][] } = {}) {
    const run = { id: "run1", routineId: "r1", threadId: "t1", triggerSource: trigger };
    return createCloudLendingTurns({
      store: {
        groupByThread: () => undefined,
        messagesFor: () => [routinePrompt],
        botByThread: () => ({ id: "b1" }),
        taskByThread: () => ({ threadId: "t1", routineRunId: "run1" }),
      } as never,
      cloudHome: true,
      directRequest: () => ({ messageId: "m1", generations: new Set(["g1"]), automation: trigger }),
      threadStarter: () => undefined,
      ownerPerson: (person) => person === OWNER,
      cardAnswerer: () => undefined,
      activeRoutineRun: () => run as never,
      ownerStartedRun: () => ownerStarted,
      routineRunIsOwners: () => ownerAuthored,
      memoryChangedBySomeoneElse: () => flagged,
      routines: () => ({ listRoutines: () => [{ id: "r1", name: "Morning inbox" }] }) as never,
      routineAuthors: { authored: () => ownerAuthored },
      lentPlatform: () => "darwin",
      routineRefused: (...args) => { refused.push(args); },
    });
  }
  const changed = "\"Morning inbox\" can't use your Mac because it isn't confirmed as yours: it was last changed or made outside your own chats. Open it and save it to make it yours again.";

  it("its scheduled run is told, by name, how to make it theirs again", async () => {
    const host = routineRun();
    await expect(host.cloudLendingRefusal(turn)).resolves.toBe("not-owner");
    await expect(host.cloudLendingRefusalNotice(turn)).resolves.toBe(changed);
    await expect(host.cloudLendingRefusalForBot(turn)).resolves.toBe(`${changed} ${ONLY_THE_PERSON}`);
    await expect(routineRun({ trigger: "startup" }).cloudLendingRefusalNotice(turn)).resolves.toBe(changed);
    await expect(routineRun({ trigger: "manual", ownerStarted: true }).cloudLendingRefusalNotice(turn)).resolves.toBe(changed);
  });
  it("a refused call records the run and its routine for the run's own ending, and nothing else does", async () => {
    const refused: unknown[][] = [];
    const host = routineRun({ refused });
    await host.cloudLendingRefusalNotice(turn);
    expect(refused, "only a call the bot was refused").toEqual([]);
    await host.cloudLendingRefusalForBot(turn);
    await host.cloudLendingRefusalForBot(turn, false);
    expect(refused, "a use, then a listing").toEqual([["t1", "run1", "Morning inbox", true], ["t1", "run1", "Morning inbox", false]]);
    const others: unknown[][] = [];
    for (const options of [{ ownerAuthored: true }, { trigger: "webhook" as const }, { trigger: "manual" as const }, { flagged: true }]) {
      await routineRun({ ...options, refused: others }).cloudLendingRefusalForBot(turn);
    }
    expect(others).toEqual([]);
  });
  it("the owner's own routine still runs, and every other refusal keeps its words", async () => {
    await expect(routineRun({ ownerAuthored: true }).cloudLendingRefusalNotice(turn)).resolves.toBeNull();
    for (const host of [routineRun({ trigger: "webhook" }), routineRun({ trigger: "manual" }), routineRun({ flagged: true })]) {
      await expect(host.cloudLendingRefusalNotice(turn)).resolves.not.toBeNull();
      await expect(host.cloudLendingRefusalNotice(turn)).resolves.not.toContain("isn't confirmed as yours");
    }
  });
});
