import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudOfferPlan, CloudPlanAllowances, CloudRoom, CloudUsage } from "../../electron/cloud-home.mjs";
import { UPGRADE_SOURCES } from "../../electron/cloud-account.mjs";
import { setLocale } from "@/lib/i18n";
import type { OnboardingStatus } from "@/lib/onboarding";
import type { Message } from "@/state/store";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
import {
  browserUpgradeCardView, chatLimitMoment, diskMoment, futureMarksPatch, periodStart, planStep, trialRunning, rememberUpgradeCardHere, UPGRADE_CARD_HINT, UPGRADE_CARD_KINDS, UPGRADE_CARD_RULES, upgradeCardMarks, upgradeCardPatch, upgradeCardRest,
  upgradeCardSource, upgradeCardView, voiceMoment, withUpgradeCardsHere, type BrowserUpgradeCardFacts, type LimitMoment, type UpgradeCardFacts,
} from "./upgrade-card";

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.UTC(2026, 11, 9, 12);
const sizes = (extra: Partial<CloudPlanAllowances>): CloudPlanAllowances => ({ cpus: 1, memoryMb: 2048, diskGb: 10, maxDiskGb: 10, computers: 1, computerHours: 10, voiceCharacters: 1, ...extra });
const PLANS: CloudOfferPlan[] = [
  { tier: "starter", amount: 1500, allowances: sizes({}) },
  { tier: "pro", amount: 4900, allowances: sizes({ cpus: 2, memoryMb: 4096, maxDiskGb: 100, computers: 2, computerHours: 50, voiceCharacters: 60_000, claudeCreditUsdPerMonth: 49 }) },
  { tier: "max", amount: 9900, allowances: sizes({ cpus: 4, memoryMb: 8192, maxDiskGb: 200, computers: 4, computerHours: 150, voiceCharacters: 180_000, claudeCreditUsdPerMonth: 99 }) },
];
const usage = (extra: Partial<CloudUsage> = {}): CloudUsage => ({ tier: "starter", resetsAt: Date.UTC(2027, 0, 1),
  meters: [{ kind: "computerHours", used: 10, max: 10, usedUp: true }, { kind: "storage", used: 9.3, max: 10 }, { kind: "voice", used: 29_000, max: 30_000 }],
  upgrades: [{ tier: "pro", amount: 4900 }, { tier: "max", amount: 9900 }], ...extra });
const record = (hintsSeen: string[] = []): OnboardingStatus => ({ completedAt: "2026-09-01", version: 1, reelSeen: true, hintsSeen });
type Row = Pick<Message, "id" | "role" | "kind" | "at" | "tool" | "automated">;
const said = (id: string, at: number, extra: Partial<Row> = {}): Row => ({ id, role: "user", kind: "text", at, ...extra });
const notice = (id: string, at: number, nameCode?: string): Row => ({ id, role: "bot", kind: "activity", at, tool: { name: "notice: words in any language", ok: true, ...(nameCode ? { nameCode } : {}) } });
const failed = (id: string, at: number, tool: Partial<NonNullable<Row["tool"]>>): Row => ({ id, role: "bot", kind: "activity", at, tool: { name: "error: words", ok: false, ...tool } });
const waiting = { now: NOW, busy: true, waitingForRoom: true };
const facts = (moment: LimitMoment | null, extra: Partial<UpgradeCardFacts> = {}): UpgradeCardFacts =>
  ({ on: true, ownCloud: true, usage: usage(), plans: PLANS, moment, record: record(), now: NOW, ...extra });

beforeEach(() => setLocale("en"));

describe("the limit a chat just met", () => {
  it("is the person's own message once it has waited over a minute for memory, and not before", () => {
    const rows = [said("m1", NOW - 90_000), notice("w1", NOW - 61_000, "server.memory.wait")];
    expect(chatLimitMoment(rows, waiting)).toEqual({ kind: "wait", key: "w1" });
    const early = [said("m1", NOW - 40_000), notice("w1", NOW - 30_000, "server.memory.wait")];
    expect(chatLimitMoment(early, waiting), "under the minute: no card, and when to look again").toEqual({ kind: "wait", key: "w1", dueAt: NOW - 30_000 + UPGRADE_CARD_RULES.waitMs });
    expect(upgradeCardView(facts(chatLimitMoment(early, waiting)))).toBeNull();
  });

  it("is never a wait that is over, another notice, a self-hosted server's wait, or a message nobody typed", () => {
    const rows = [said("m1", NOW - 90_000), notice("w1", NOW - 61_000, "server.memory.wait")];
    expect(chatLimitMoment(rows, { ...waiting, busy: false })).toBeNull();
    expect(chatLimitMoment(rows, { ...waiting, waitingForRoom: false })).toBeNull();
    expect(chatLimitMoment([...rows, notice("n2", NOW - 1_000)], waiting), "the turn has started: something came after").toBeNull();
    expect(chatLimitMoment([said("m1", NOW - 90_000), notice("n1", NOW - 61_000)], waiting), "a notice with no code").toBeNull();
    expect(chatLimitMoment([said("m1", NOW - 90_000), notice("w1", NOW - 61_000, "server.room.wait")], waiting), "a server's own room").toBeNull();
    expect(chatLimitMoment([said("m1", NOW - 90_000), notice("w1", NOW - 61_000, "server.planTurns.wait")], waiting), "a plan's turns at once: not memory, and said by its own line").toBeNull();
    expect(chatLimitMoment([said("m1", NOW - 90_000, { automated: true } as Partial<Row>), notice("w1", NOW - 61_000, "server.memory.wait")], waiting), "a routine's message").toBeNull();
    expect(chatLimitMoment([notice("w1", NOW - 61_000, "server.memory.wait")], waiting), "no message of anyone's").toBeNull();
  });

  it("stays the moment for a wait whose card is already up, once its turn starts", () => {
    const rows = [said("m1", NOW - 90_000), notice("w1", NOW - 61_000, "server.memory.wait"), notice("n2", NOW - 1_000)];
    expect(chatLimitMoment(rows, { now: NOW, busy: true, waitingForRoom: false, shownWait: "w1" })).toEqual({ kind: "wait", key: "w1" });
    expect(chatLimitMoment([...rows, said("m2", NOW)], { now: NOW, busy: false, waitingForRoom: false, shownWait: "w1" }), "the next message ends it").toBeNull();
  });

  it("is a turn stopped for memory, one the Cloud was too busy to start, or one out of cloud desktop hours, by the row's code", () => {
    const of = (tool: Partial<NonNullable<Row["tool"]>>) => chatLimitMoment([said("m1", NOW - 5_000), failed("e1", NOW - 1_000, tool)], { now: NOW, busy: false, waitingForRoom: false });
    for (const code of ["chat.notice.memoryReclaimedTask", "chat.notice.memoryReclaimedBrowser", "chat.notice.memoryReclaimedOnlyDetail"]) expect(of({ nameCode: code })).toEqual({ kind: "memory", key: "e1" });
    for (const code of ["chat.notice.cloudBusyStart", "chat.notice.cloudOutOfCpu"]) expect(of({ nameCode: code })).toEqual({ kind: "cpu", key: "e1" });
    expect(of({ place: { state: "cc-no-hours", params: { bot: "Chief" }, source: "works-on" } })).toEqual({ kind: "hours", key: "e1" });
    expect(of({ place: { state: "cc-no-hours", params: { bot: "Chief", trial: true }, source: "works-on" } }), "a free trial's hours come with its first payment, on any plan").toBeNull();
    for (const other of [{ nameCode: "chat.notice.botMemoryCap" }, { nameCode: "chat.notice.outOfProcesses" }, {}, { place: { state: "cc-at-once" as const, params: { bot: "Chief" }, source: "works-on" as const } }]) {
      expect(of(other), JSON.stringify(other)).toBeNull();
    }
  });

  it("is only the latest turn's, and only for a day", () => {
    const old = [said("m1", NOW - 5_000), failed("e1", NOW - 4_000, { nameCode: "chat.notice.memoryReclaimedTask" }), said("m2", NOW - 1_000)];
    expect(chatLimitMoment(old, { now: NOW, busy: false, waitingForRoom: false }), "a new message was sent since").toBeNull();
    const stale = [said("m1", NOW - 2 * DAY), failed("e1", NOW - 2 * DAY + 1_000, { nameCode: "chat.notice.memoryReclaimedTask" })];
    expect(chatLimitMoment(stale, { now: NOW, busy: false, waitingForRoom: false })).toBeNull();
  });

  it("is the disk at 90% of the plan's limit, never under it", () => {
    expect(diskMoment(usage())).toEqual({ kind: "disk", key: `disk:${Date.UTC(2027, 0, 1)}` });
    expect(diskMoment(usage({ meters: [{ kind: "storage", used: 8.9, max: 10 }] }))).toBeNull();
    expect(diskMoment(usage({ meters: [] }))).toBeNull();
    expect(diskMoment(null)).toBeNull();
  });
});

describe("what the card says", () => {
  const view = (kind: LimitMoment["kind"], extra: Partial<UpgradeCardFacts> = {}) => upgradeCardView(facts({ kind, key: "k" }, extra));

  it("names what happened and what the next plan has for it, in the catalog's own numbers, with the price", () => {
    expect(view("wait")).toEqual({ kind: "wait", key: "k", tier: "pro", cause: "This message has waited over a minute for memory on this Cloud.",
      offer: "Pro has 4 GB of memory and 2 CPUs, so more bots can work at once.", price: "$49 a month. Today you pay only for the rest of this month.", action: "Upgrade to Pro" });
    expect(view("memory")?.cause).toBe("This Cloud ran out of memory while this task was running.");
    expect(view("cpu")?.cause).toBe("This Cloud was too busy to start this task.");
    expect(view("hours")).toMatchObject({ cause: "Your plan's cloud desktop hours are used up.", offer: "Pro includes 50 cloud desktop hours a month." });
    expect(view("disk")).toMatchObject({ cause: "This Cloud's storage is 93% full: 9.3 GB of 10 GB.", offer: "Pro grows to 100 GB of storage." });
  });

  it("offers the cheapest plan up, and on Pro that is Max", () => {
    expect(view("memory", { usage: usage({ tier: "pro", upgrades: [{ tier: "max", amount: 9900 }] }) })).toMatchObject({ tier: "max", offer: "Max has 8 GB of memory and 4 CPUs, so more bots can work at once.", action: "Upgrade to Max" });
  });

  it("is for nobody in a free trial, whatever the limit: neither the snapshot's trial nor the usage's", () => {
    for (const kind of UPGRADE_CARD_KINDS) {
      expect(view(kind, { usage: usage({ trialEndsAt: NOW + 5 * DAY }) }), kind).toBeNull();
      expect(view(kind, { trial: true }), kind).toBeNull();
      expect(view(kind, { usage: usage({ trialEndsAt: NOW - 90 * DAY }) }), `${kind}: an old trial end left on a paying account's record is no trial`).not.toBeNull();
    }
    expect(trialRunning({ state: "active" }, usage(), NOW)).toBe(true);
    for (const state of ["ending", "processing", "late"]) expect(trialRunning({ state }, usage(), NOW), state).toBe(true);
    expect(trialRunning({ state: "ended" }, usage(), NOW)).toBe(false);
    expect(trialRunning(undefined, usage({ trialEndsAt: NOW + 1 }), NOW)).toBe(true);
    expect(trialRunning(null, usage({ trialEndsAt: NOW }), NOW)).toBe(false);
    expect(trialRunning(undefined, usage(), NOW)).toBe(false);
  });

  it("never words a trial, a guarantee, a refund, a discount, a yearly price or a speed-up", () => {
    for (const kind of UPGRADE_CARD_KINDS) {
      const shown = view(kind)!;
      expect([shown.cause, shown.offer, shown.price, shown.action].join(" "), kind).not.toMatch(/trial|guarantee|refund|money|discount|free|year|% off|hurry|only today|faster/i);
    }
  });

  it("says nothing it has no number for: no catalog means the room offer's memory and disk, and no card without either", () => {
    const room: CloudRoom = { id: "r", cause: { kind: "memory", waits: 1, waitMinutes: 2, stopped: 0 }, plan: { tier: "pro", amount: 4900, memoryMb: 4096, fromMemoryMb: 2048, diskGb: 100, fromDiskGb: 10 } };
    expect(view("memory", { plans: [], room })?.offer).toBe("Pro has 4 GB of memory, so more bots can work at once.");
    expect(view("disk", { plans: [], room })?.offer).toBe("Pro grows to 100 GB of storage.");
    expect(view("cpu", { plans: [], room }), "no CPU count anywhere").toBeNull();
    for (const kind of UPGRADE_CARD_KINDS) expect(view(kind, { plans: [] }), kind).toBeNull();
    for (const kind of UPGRADE_CARD_KINDS) expect(view(kind, { plans: null, room }), `${kind}: nothing while the catalog loads, on an organization's desktop, or from an app without one`).toBeNull();
    expect(view("hours", { plans: [PLANS[0]!] }), "the next plan isn't in the catalog").toBeNull();
  });

  it("shows no card when the next plan doesn't raise what ran short", () => {
    const flat = PLANS.map((plan) => plan.tier === "pro" ? { ...plan, allowances: sizes({ cpus: 2, memoryMb: 2048, maxDiskGb: 10, computerHours: 10 }) } : plan);
    expect(view("memory", { plans: flat })).toBeNull();
    expect(view("hours", { plans: flat })).toBeNull();
    expect(view("disk", { plans: flat })).toBeNull();
    expect(planStep(usage(), flat)).toEqual({ tier: "pro", amount: 4900, cpus: { from: 1, to: 2 } });
  });
});

describe("who never sees it", () => {
  const moment: LimitMoment = { kind: "memory", key: "e1" };

  it("nobody while the server's switch or promotional messages are off", () => {
    expect(upgradeCardView(facts(moment))).not.toBeNull();
    expect(upgradeCardView(facts(moment, { on: false }))).toBeNull();
  });

  it("nobody who isn't on their own Cloud with its plan read: a team's Cloud, a server, a browser, a phone", () => {
    expect(upgradeCardView(facts(moment, { ownCloud: false }))).toBeNull();
    expect(upgradeCardView(facts(moment, { usage: null }))).toBeNull();
  });

  it("nobody on the top plan, or where the app can't move plans itself: there is no upgrade button to show", () => {
    expect(upgradeCardView(facts(moment, { usage: usage({ tier: "max", upgrades: [] }) }))).toBeNull();
    expect(upgradeCardView(facts(moment, { usage: usage({ upgrades: [] }) }))).toBeNull();
    expect(upgradeCardView(facts(moment, { usage: usage({ tier: "team", upgrades: [] }) }))).toBeNull();
  });

  it("nobody while the sidebar's own card says the same thing", () => {
    expect(upgradeCardView(facts(moment, { sidebar: { room: "memory" } }))).toBeNull();
    expect(upgradeCardView(facts({ kind: "wait", key: "w" }, { sidebar: { room: "memory" } }))).toBeNull();
    expect(upgradeCardView(facts({ kind: "disk", key: "d" }, { sidebar: { room: "disk" } }))).toBeNull();
    expect(upgradeCardView(facts({ kind: "disk", key: "d" }, { sidebar: { meters: ["storage"] } }))).toBeNull();
    expect(upgradeCardView(facts({ kind: "disk", key: "d" }, { sidebar: { room: "memory", meters: ["computerHours"] } })), "another cause").not.toBeNull();
    expect(upgradeCardView(facts({ kind: "hours", key: "h" }, { sidebar: { room: "memory", meters: ["computerHours"] } })), "the chat's own failure is said in the chat").not.toBeNull();
  });
});

describe("how often", () => {
  const moment: LimitMoment = { kind: "memory", key: "e2" };

  it("once in 24 hours per kind, by the clock and not the calendar: shown rests it, except the very card this page is showing", () => {
    const shown = record([`upc-memory-s${NOW - HOUR}`]);
    expect(upgradeCardRest(shown, "memory", NOW)).toBe("shown");
    expect(upgradeCardView(facts(moment, { record: shown }))).toBeNull();
    expect(upgradeCardView(facts(moment, { record: shown, showing: "e2" })), "it stays up").not.toBeNull();
    expect(upgradeCardView(facts(moment, { record: shown, showing: "e1" })), "another moment of the day").toBeNull();
    expect(upgradeCardView(facts({ kind: "hours", key: "h" }, { record: shown })), "another kind").not.toBeNull();
    const lateNight = Date.UTC(2026, 11, 9, 23, 55);
    expect(upgradeCardRest(record([`upc-memory-s${lateNight}`]), "memory", lateNight + 10 * 60_000), "ten minutes on, across midnight").toBe("shown");
    expect(upgradeCardRest(record([`upc-memory-s${lateNight}`]), "memory", lateNight + DAY - 1)).toBe("shown");
    expect(upgradeCardRest(record([`upc-memory-s${lateNight}`]), "memory", lateNight + DAY)).toBeNull();
  });

  it("a mark dated after now, from a clock that was ahead, counts as made now: it never rests a card for longer than its rule", () => {
    const ahead = record([`upc-memory-x${NOW + 365 * DAY}`, `upc-wait-s${NOW + 365 * DAY}`]);
    expect(upgradeCardRest(ahead, "memory", NOW), "read as made now").toBe("hidden");
    const repaired = record(futureMarksPatch(record(["met-chief", ...ahead.hintsSeen, `cloud-popup-s${NOW + 30 * DAY}`, `upc-disk-s${NOW - DAY}`]), NOW)!.onboarding.hintsSeen);
    expect(repaired.hintsSeen, "and saved as made now, the popup's with them").toEqual(["met-chief", `upc-memory-x${NOW}`, `upc-wait-s${NOW}`, `cloud-popup-s${NOW}`, `upc-disk-s${NOW - DAY}`]);
    expect(upgradeCardRest(repaired, "memory", NOW + 7 * DAY), "a week on, not a year").toBeNull();
    expect(upgradeCardRest(repaired, "wait", NOW + DAY)).toBeNull();
    expect(futureMarksPatch(repaired, NOW), "nothing left to put right").toBeNull();
    expect(futureMarksPatch(undefined, NOW)).toBeNull();
  });

  it("hidden by the person: not for seven full days, for that kind, whatever this page was showing", () => {
    const hidden = record([`upc-memory-x${NOW}`]);
    expect(upgradeCardView(facts(moment, { record: hidden, showing: "e2" }))).toBeNull();
    expect(upgradeCardRest(hidden, "memory", NOW + 7 * DAY - 1)).toBe("hidden");
    expect(upgradeCardRest(hidden, "memory", NOW + 7 * DAY)).toBeNull();
    expect(upgradeCardRest(hidden, "wait", NOW)).toBeNull();
  });

  it("the disk card, whose cause stands: once per billing period, and hidden for the period", () => {
    const disk: LimitMoment = { kind: "disk", key: "d" }, period = periodStart(usage().resetsAt);
    expect(period).toBe(Date.UTC(2026, 11, 1));
    const shown = record([`upc-disk-s${period + 2 * DAY}`]);
    expect(upgradeCardView(facts(disk, { record: shown })), "a week later in the same period").toBeNull();
    expect(upgradeCardView(facts(disk, { record: shown, showing: "d" })), "the card on screen stays").not.toBeNull();
    expect(upgradeCardView(facts(disk, { record: record([`upc-disk-x${period + 2 * DAY}`]), now: period + 20 * DAY })), "hidden: not eight days later either").toBeNull();
    const next = usage({ resetsAt: Date.UTC(2027, 1, 1) });
    expect(upgradeCardView(facts(disk, { record: shown, usage: next, now: Date.UTC(2027, 0, 3) })), "the next period").not.toBeNull();
    expect(upgradeCardView(facts(disk, { record: record([`upc-disk-x${Date.UTC(2026, 11, 30)}`]), usage: next, now: Date.UTC(2027, 0, 3) })), "hidden four days ago").toBeNull();
    expect(upgradeCardView(facts(disk, { sidebar: { usageHidden: true } })), "the sidebar's usage card was hidden for this period").toBeNull();
    expect(upgradeCardView(facts(moment, { sidebar: { usageHidden: true } })), "which says nothing of memory").not.toBeNull();
  });

  it("keeps one mark per kind in the record, replaces the older one, and drops any card's mark too old to matter", () => {
    const before = record(["met-chief", `upc-memory-s${NOW - 3 * DAY}`, `upc-disk-s${NOW - DAY}`, `upc-wait-x${NOW - 40 * DAY}`]);
    expect(upgradeCardPatch(before, "memory", "s", NOW)).toEqual({ onboarding: { hintsSeen: ["met-chief", `upc-disk-s${NOW - DAY}`, `upc-memory-s${NOW}`] } });
    expect(upgradeCardPatch(record([`upc-memory-s${NOW - 1_000}`]), "memory", "s", NOW), "said a moment ago").toBeNull();
    expect(upgradeCardPatch(record(["met-chief"]), "memory", "x", NOW)?.onboarding.hintsSeen).toEqual(["met-chief", `upc-memory-x${NOW}`]);
    let filled = record(Array.from({ length: 86 }, (_, index) => `other-${index}`));
    for (let round = 0; round < 60; round++) for (const kind of UPGRADE_CARD_KINDS) for (const mark of ["s", "x"] as const) {
      filled = record(upgradeCardPatch(filled, kind, mark, NOW + round * DAY)!.onboarding.hintsSeen);
    }
    expect(filled.hintsSeen, "sixty days of every card: never more than one of each").toHaveLength(100);
    expect(upgradeCardMarks(filled)).toHaveLength(14);
    for (const hint of filled.hintsSeen.slice(86)) { expect(hint).toMatch(UPGRADE_CARD_HINT); expect(hint.length, "a hint is at most 60 characters").toBeLessThanOrEqual(60); }
  });

  describe("in this page's own storage", () => {
    beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ["Date"] }); });
    afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

    it("keeps the same marks, so a save the server refuses still rests the card", () => {
      const kept = new Map<string, string>();
      vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
      const unsaved = record(["met-chief"]);
      expect(withUpgradeCardsHere(unsaved)).toBe(unsaved);
      rememberUpgradeCardHere("memory", "s", NOW - 2 * HOUR); rememberUpgradeCardHere("memory", "s", NOW - HOUR); rememberUpgradeCardHere("wait", "x", NOW - HOUR);
      expect(upgradeCardMarks(withUpgradeCardsHere(unsaved))).toEqual([{ kind: "memory", mark: "s", at: NOW - HOUR }, { kind: "wait", mark: "x", at: NOW - HOUR }]);
      expect(upgradeCardView(facts(moment, { record: withUpgradeCardsHere(unsaved) }))).toBeNull();
      expect(upgradeCardView(facts({ kind: "wait", key: "w" }, { record: withUpgradeCardsHere(unsaved) }))).toBeNull();
      expect(withUpgradeCardsHere(undefined), "nothing is made of a record that hasn't loaded").toBeUndefined();
    });

    it("reads as nothing where storage is blocked or holds something else", () => {
      const unsaved = record();
      vi.stubGlobal("localStorage", { getItem: () => '["upc-memory-s12", "elsewhere", 7]', setItem: () => { throw new Error("blocked"); } });
      expect(upgradeCardMarks(withUpgradeCardsHere(unsaved))).toEqual([{ kind: "memory", mark: "s", at: 12 }]);
      const kept = new Map([["openmausbot.upgradeCards.v1", JSON.stringify([`upc-memory-x${NOW + 365 * DAY}`])]]);
      vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
      expect(upgradeCardMarks(withUpgradeCardsHere(unsaved)), "a mark dated ahead is dated now").toEqual([{ kind: "memory", mark: "x", at: NOW }]);
      expect(kept.get("openmausbot.upgradeCards.v1"), "for good").toBe(JSON.stringify([`upc-memory-x${NOW}`]));
      expect(() => rememberUpgradeCardHere("memory", "s", NOW)).not.toThrow();
      vi.stubGlobal("localStorage", { getItem: () => "{not json", setItem: () => {} });
      expect(withUpgradeCardsHere(unsaved)).toBe(unsaved);
    });
  });
});

it("each kind's Upgrade carries a source that main lets through, its own where installed apps know it", () => {
  for (const kind of UPGRADE_CARD_KINDS) expect(UPGRADE_SOURCES, kind).toContain(upgradeCardSource(kind));
  expect(UPGRADE_CARD_KINDS.map(upgradeCardSource)).toEqual(["upgrade_card_wait", "upgrade_card_memory", "upgrade_card_cpu", "upgrade_card_hours", "app_usage", "app_usage", "upgrade_card_disk"]);
});

describe("the plan's Claude credit and voice, running out", () => {
  it("credit is the turn the Cloud's own Claude credit could not pay for, never a person's own Claude or ChatGPT limit", () => {
    const at = (tool: Partial<NonNullable<Row["tool"]>>) => chatLimitMoment([said("m", NOW - 9_000), failed("f", NOW - 1_000, tool)], waiting)?.kind ?? null;
    expect(at({ trialCredit: "used_up" })).toBe("credit");
    for (const other of ["ended", "paused", "too_low"] as const) expect(at({ trialCredit: other }), other).toBeNull();
    expect(at({ limitResetsAt: NOW + HOUR })).toBeNull();
    expect(at({ setup: true })).toBeNull();
  });

  it("voice is the month's included voice from 90%, since a reply that would pass its end is refused, and rests until the next billing period", () => {
    const voice = (used: number) => usage({ meters: [{ kind: "voice", used, max: 30_000 }] });
    expect(voiceMoment(voice(26_000))).toBeNull();
    const moment = voiceMoment(voice(29_700))!;
    expect(moment.kind).toBe("voice");
    expect(upgradeCardView(facts(moment, { usage: voice(29_700) }))).toMatchObject({ cause: "You've used 99% of this month's voice replies.", offer: "Pro includes about 60 minutes of voice replies a month." });
    const seen = record([`upc-voice-s${NOW - 3 * DAY}`]);
    expect(upgradeCardView(facts(moment, { usage: voice(30_000), record: seen }))).toBeNull();
  });

  it("credit names the next plan's monthly amount, and says nothing where that plan has no more of it, or only in its first month", () => {
    const moment: LimitMoment = { kind: "credit", key: "f" };
    expect(upgradeCardView(facts(moment))).toMatchObject({ cause: "Your included Claude credit is used up.", offer: "Pro includes $49 of Claude credit every month.", action: "Upgrade to Pro" });
    const pro = (extra: Partial<CloudPlanAllowances>) => PLANS.map((plan) => plan.tier === "pro" ? { ...plan, allowances: { ...plan.allowances!, ...extra } } : plan);
    expect(upgradeCardView(facts(moment, { plans: pro({ claudeCreditFirstMonthOnly: true }) }))).toBeNull();
    expect(upgradeCardView(facts(moment, { plans: pro({ claudeCreditUsdPerMonth: undefined }) }))).toBeNull();
    expect(upgradeCardView(facts(moment, { plans: [] }))).toBeNull();
    expect(upgradeCardView(facts(moment, { trial: true }))).toBeNull();
  });
});

describe("in a browser, where no app can read or change the plan", () => {
  const moment: LimitMoment = { kind: "memory", key: "f" };
  const seen = (extra: Partial<BrowserUpgradeCardFacts> = {}) => browserUpgradeCardView({ on: true, plan: "pro", moment, record: record(), trial: false, url: "https://plan.example.test/?upgrade=1", now: NOW, ...extra });

  it("says what happened and opens the Plan page, on every plan that has a bigger one", () => {
    for (const plan of ["starter", "personal", "pro"]) expect(seen({ plan }), plan).toMatchObject({ kind: "memory", cause: "This Cloud ran out of memory while this task was running.",
      offer: "Consider upgrading your plan: a bigger one has more.", price: "", action: "Upgrade", url: "https://plan.example.test/?upgrade=1" });
  });

  it("is not shown on the top plan, a team's, an unknown one, in a trial, before the Admin said whether one runs, or for a limit this page has no numbers for", () => {
    for (const plan of ["max", "team", "business", undefined]) expect(seen({ plan }), String(plan)).toBeNull();
    expect(seen({ on: false })).toBeNull();
    for (const trial of [true, undefined]) expect(seen({ trial }), String(trial)).toBeNull();
    for (const kind of ["credit", "voice", "disk"] as const) expect(seen({ moment: { kind, key: "f" } }), kind).toBeNull();
    expect(seen({ moment: { kind: "wait", key: "f", dueAt: NOW + 5_000 } })).toBeNull();
  });

  it("rests as it does in the app: once a day, and a week once hidden", () => {
    expect(seen({ record: record([`upc-memory-s${NOW - HOUR}`]) })).toBeNull();
    expect(seen({ record: record([`upc-memory-s${NOW - HOUR}`]), showing: "f" })).not.toBeNull();
    expect(seen({ record: record([`upc-memory-x${NOW - 2 * DAY}`]), showing: "f" })).toBeNull();
    expect(seen({ record: record([`upc-memory-s${NOW - 2 * DAY}`]) })).not.toBeNull();
  });
});
