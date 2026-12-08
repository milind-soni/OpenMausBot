import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudOfferPlan, CloudPlanAllowances, CloudRoom, CloudUsage } from "../../electron/cloud-home.mjs";
import { UPGRADE_SOURCES } from "../../electron/cloud-account.mjs";
import { setLocale } from "@/lib/i18n";
import type { OnboardingStatus } from "@/lib/onboarding";
import type { Message } from "@/state/store";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
import {
  chatLimitMoment, diskMoment, planStep, UPGRADE_CARD_HINT, UPGRADE_CARD_KINDS, UPGRADE_CARD_RULES, upgradeCardPatch, upgradeCardRest, upgradeCardSource, upgradeCardView,
  type LimitMoment, type UpgradeCardFacts,
} from "./upgrade-card";

const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 9, 12);
const sizes = (extra: Partial<CloudPlanAllowances>): CloudPlanAllowances => ({ cpus: 1, memoryMb: 2048, diskGb: 10, maxDiskGb: 10, computers: 1, computerHours: 10, voiceCharacters: 1, ...extra });
const PLANS: CloudOfferPlan[] = [
  { tier: "starter", amount: 1500, allowances: sizes({}) },
  { tier: "pro", amount: 4900, allowances: sizes({ cpus: 2, memoryMb: 4096, maxDiskGb: 100, computers: 2, computerHours: 50 }) },
  { tier: "max", amount: 9900, allowances: sizes({ cpus: 4, memoryMb: 8192, maxDiskGb: 200, computers: 4, computerHours: 150 }) },
];
const usage = (extra: Partial<CloudUsage> = {}): CloudUsage => ({ tier: "starter", resetsAt: Date.UTC(2027, 0, 1),
  meters: [{ kind: "computerHours", used: 10, max: 10, usedUp: true }, { kind: "storage", used: 9.3, max: 10 }],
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

  it("promises nothing charged today only while a free trial's first charge is days away", () => {
    expect(view("memory", { usage: usage({ trialEndsAt: NOW + 5 * DAY }) })?.price).toBe("$49 a month once your trial ends. Nothing is charged today.");
    expect(view("memory", { usage: usage({ trialEndsAt: NOW + DAY / 2 }) })?.price).toBe("$49 a month once your trial ends.");
    expect(view("hours", { usage: usage({ trialEndsAt: NOW + 5 * DAY }) }), "no plan gives a trial more hours today").toBeNull();
  });

  it("says nothing it has no number for: no catalog means the room offer's memory and disk, and no card without either", () => {
    const room: CloudRoom = { id: "r", cause: { kind: "memory", waits: 1, waitMinutes: 2, stopped: 0 }, plan: { tier: "pro", amount: 4900, memoryMb: 4096, fromMemoryMb: 2048, diskGb: 100, fromDiskGb: 10 } };
    expect(view("memory", { plans: [], room })?.offer).toBe("Pro has 4 GB of memory, so more bots can work at once.");
    expect(view("disk", { plans: null, room })?.offer).toBe("Pro grows to 100 GB of storage.");
    expect(view("cpu", { plans: [], room }), "no CPU count anywhere").toBeNull();
    for (const kind of UPGRADE_CARD_KINDS) expect(view(kind, { plans: null }), kind).toBeNull();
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
  const today = Math.floor(NOW / DAY);

  it("once a day per kind: shown today rests it, except the very card this page is showing", () => {
    const shown = record([`upc-memory-s${today}`]);
    expect(upgradeCardRest(shown, "memory", NOW)).toBe("shown");
    expect(upgradeCardView(facts(moment, { record: shown }))).toBeNull();
    expect(upgradeCardView(facts(moment, { record: shown, showing: "e2" })), "it stays up").not.toBeNull();
    expect(upgradeCardView(facts(moment, { record: shown, showing: "e1" })), "another moment of the day").toBeNull();
    expect(upgradeCardView(facts({ kind: "hours", key: "h" }, { record: shown })), "another kind").not.toBeNull();
    expect(upgradeCardRest(shown, "memory", NOW + DAY), "the next day").toBeNull();
  });

  it("hidden by the person: not for seven days, for that kind, whatever this page was showing", () => {
    const hidden = record([`upc-memory-x${today}`]);
    expect(upgradeCardView(facts(moment, { record: hidden, showing: "e2" }))).toBeNull();
    expect(upgradeCardRest(hidden, "memory", NOW + 6 * DAY)).toBe("hidden");
    expect(upgradeCardRest(hidden, "memory", NOW + 7 * DAY)).toBeNull();
    expect(upgradeCardRest(hidden, "wait", NOW)).toBeNull();
  });

  it("keeps one mark per kind in the record, replacing the older one", () => {
    const before = record(["met-chief", `upc-memory-s${today - 3}`, `upc-disk-s${today - 1}`]);
    expect(upgradeCardPatch(before, "memory", "s", NOW)).toEqual({ onboarding: { hintsSeen: ["met-chief", `upc-disk-s${today - 1}`, `upc-memory-s${today}`] } });
    expect(upgradeCardPatch(record([`upc-memory-s${today}`]), "memory", "s", NOW), "said already").toBeNull();
    expect(upgradeCardPatch(before, "memory", "x", NOW)?.onboarding.hintsSeen).toEqual([...before.hintsSeen, `upc-memory-x${today}`]);
    for (const kind of UPGRADE_CARD_KINDS) for (const mark of ["s", "x"] as const) {
      const hint = upgradeCardPatch(record(), kind, mark, NOW)!.onboarding.hintsSeen[0]!;
      expect(hint).toMatch(UPGRADE_CARD_HINT); expect(hint.length, "a hint is at most 60 characters").toBeLessThanOrEqual(60);
    }
  });
});

it("each kind's Upgrade carries its own source, one main lets through", () => {
  for (const kind of UPGRADE_CARD_KINDS) expect(UPGRADE_SOURCES, kind).toContain(upgradeCardSource(kind));
  expect(new Set(UPGRADE_CARD_KINDS.map(upgradeCardSource)).size).toBe(UPGRADE_CARD_KINDS.length);
});
