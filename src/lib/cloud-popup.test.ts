import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudOfferPlan, CloudPlanAllowances, CloudUsage } from "../../electron/cloud-home.mjs";
import { CHECKOUT_SOURCES, UPGRADE_SOURCES } from "../../electron/cloud-account.mjs";
import { CLOUD_SOURCES } from "@/lib/cloud-plan";
import { setLocale } from "@/lib/i18n";
import type { OnboardingStatus } from "@/lib/onboarding";
import { futureMarksPatch, planStep } from "@/lib/upgrade-card";
import {
  cardWithinDay, CLOUD_POPUP_OFF, CLOUD_POPUP_RULES, CLOUD_POPUP_SOURCE, cloudPopupPatch, cloudPopupRest, firstUsedAt, planLimitMet, rememberCloudPopupHere, UPGRADE_POPUP_SOURCE,
  upgradePopupView, withCloudPopupHere,
} from "./cloud-popup";

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = new Date(2026, 11, 9, 12).getTime();
const record = (hintsSeen: string[] = [], extra: Partial<OnboardingStatus> = {}): OnboardingStatus => ({ completedAt: "", version: 1, reelSeen: true, hintsSeen, ...extra });
const sizes = (extra: Partial<CloudPlanAllowances>): CloudPlanAllowances => ({ cpus: 1, memoryMb: 2048, diskGb: 10, maxDiskGb: 10, computers: 1, computerHours: 10, voiceCharacters: 1, ...extra });
const PLANS: CloudOfferPlan[] = [
  { tier: "starter", amount: 1500, allowances: sizes({}) },
  { tier: "pro", amount: 4900, allowances: sizes({ cpus: 2, memoryMb: 4096, maxDiskGb: 100, computers: 2, computerHours: 50 }) },
];
const usage = (extra: Partial<CloudUsage> = {}): CloudUsage => ({ tier: "starter", resetsAt: Date.UTC(2027, 0, 1), meters: [{ kind: "computerHours", used: 1, max: 10 }],
  upgrades: [{ tier: "pro", amount: 4900 }], ...extra });

beforeEach(() => setLocale("en"));

describe("when the popup comes to someone with no plan", () => {
  it("not before the third day of using the app, counted in the person's own days", () => {
    const rest = (since: number | null) => cloudPopupRest({ record: record(), now: NOW, since }, "none");
    expect(CLOUD_POPUP_RULES.firstUseDay).toBe(3);
    expect(rest(NOW - 60_000), "the first day").toBe("early");
    expect(rest(NOW - DAY), "the second day").toBe("early");
    expect(rest(new Date(2026, 11, 7, 23, 59).getTime()), "the third day, by the calendar").toBeNull();
    expect(rest(NOW - 400 * DAY)).toBeNull();
    expect(rest(null), "nothing says how long: not yet").toBe("early");
  });

  it("then at most once in fourteen full days, by the clock, and never after Don't show again", () => {
    const rest = (hints: string[], now = NOW) => cloudPopupRest({ record: record(hints), now, since: NOW - 400 * DAY }, "none");
    expect(rest([`cloud-popup-s${NOW}`])).toBe("shown");
    expect(rest([`cloud-popup-s${NOW}`], NOW + 14 * DAY - 1), "a millisecond short").toBe("shown");
    expect(rest([`cloud-popup-s${NOW}`], NOW + 14 * DAY)).toBeNull();
    expect(rest([`cloud-popup-s${NOW + 365 * DAY}`], NOW), "a mark from a clock that was ahead reads as made now").toBe("shown");
    expect(rest(futureMarksPatch(record([`cloud-popup-s${NOW + 365 * DAY}`]), NOW)!.onboarding.hintsSeen, NOW + 14 * DAY), "and, saved as made now, rests fourteen days, not a year").toBeNull();
    expect(rest([`cloud-popup-s${NOW - 30 * DAY}`, CLOUD_POPUP_OFF])).toBe("off");
    expect(rest([CLOUD_POPUP_OFF], NOW + 400 * DAY)).toBe("off");
  });

  it("an earlier release's one-time popup counts as shown now, once: it comes back only after the full rest", () => {
    expect(cloudPopupRest({ record: record(), now: NOW, since: NOW - 400 * DAY, seenBefore: true }, "none")).toBe("adopt");
    const adopted = record(cloudPopupPatch(record(), NOW, { also: ["cloud-offer-2026-12"] })!.onboarding.hintsSeen);
    expect(cloudPopupRest({ record: adopted, now: NOW + DAY, since: NOW - 400 * DAY, seenBefore: true }, "none")).toBe("shown");
    expect(cloudPopupRest({ record: adopted, now: NOW + 14 * DAY, since: NOW - 400 * DAY, seenBefore: true }, "none")).toBeNull();
  });

  it("reads first use from the welcome's end or the oldest conversation, whichever is earlier", () => {
    expect(firstUsedAt(record([], { completedAt: "2026-12-01T10:00:00.000Z" }), [])).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
    expect(firstUsedAt(record([], { completedAt: "2026-12-01T10:00:00.000Z" }), [{ tasks: [{ createdAt: 5_000 }, {}] }, {}])).toBe(5_000);
    expect(firstUsedAt(record(), [{ tasks: [{}] }])).toBeNull();
    expect(firstUsedAt(undefined, [])).toBeNull();
  });
});

describe("when it comes to someone who pays for a plan", () => {
  const step = planStep(usage(), PLANS);

  it("after seven days of using the Cloud, or as soon as a limit was met", () => {
    const rest = (since: number | null, limitMet = false) => cloudPopupRest({ record: record(), now: NOW, since, limitMet }, "plan");
    expect(rest(NOW - 6 * DAY)).toBe("early");
    expect(rest(NOW - 7 * DAY)).toBeNull();
    expect(rest(null)).toBe("early");
    expect(rest(NOW - DAY, true)).toBeNull();
    expect(rest(null, true)).toBeNull();
    expect(cloudPopupRest({ record: record([`cloud-popup-s${NOW - 3 * DAY}`]), now: NOW, since: NOW - 30 * DAY, limitMet: true }, "plan"), "still once in fourteen days").toBe("shown");
  });

  it("never on the same day as a chat's card: one shown or hidden within 24 hours, or on screen now, holds it", () => {
    expect(cardWithinDay(record([`upc-memory-s${NOW - HOUR}`]), NOW)).toBe(true);
    expect(cardWithinDay(record([`upc-memory-x${NOW - 23 * HOUR}`]), NOW)).toBe(true);
    expect(cardWithinDay(record([`upc-memory-s${NOW - DAY}`, `upc-wait-x${NOW - 3 * DAY}`]), NOW)).toBe(false);
    expect(cardWithinDay(record(["met-chief"]), NOW)).toBe(false);
    expect(cardWithinDay(record([`upc-memory-s${NOW + 365 * DAY}`]), NOW), "dated ahead: as if now").toBe(true);
    const held = { record: record(), now: NOW, since: NOW - 30 * DAY, limitMet: true, cardToday: true };
    expect(cloudPopupRest(held, "plan")).toBe("early");
    expect(cloudPopupRest({ ...held, record: record([`cloud-popup-s${NOW - 20 * DAY}`]) }, "plan"), "nor when it is due again").toBe("early");
    expect(cloudPopupRest({ ...held, cardToday: false }, "plan")).toBeNull();
  });

  it("a limit was met: a card shown at least a day ago (never one only hidden), a Cloud short on room, or an allowance the next plan raises at 80%", () => {
    expect(planLimitMet(record(), usage(), null, step, NOW)).toBe(false);
    expect(planLimitMet(record([`upc-wait-s${NOW - 2 * DAY}`]), usage(), null, step, NOW)).toBe(true);
    expect(planLimitMet(record([`upc-wait-s${NOW - HOUR}`]), usage(), null, step, NOW), "shown today: not yet").toBe(false);
    expect(planLimitMet(record([`upc-wait-x${NOW - 2 * DAY}`]), usage(), null, step, NOW), "hidden is no limit met").toBe(false);
    expect(planLimitMet(record(), usage(), { id: "r", cause: { kind: "disk", usedGb: 9, capGb: 10 }, tip: true }, step, NOW)).toBe(true);
    expect(planLimitMet(record(), usage({ meters: [{ kind: "computerHours", used: 8, max: 10 }] }), null, step, NOW)).toBe(true);
    expect(planLimitMet(record(), usage({ meters: [{ kind: "storage", used: 9, max: 10 }] }), null, step, NOW)).toBe(true);
    for (const kind of ["voice", "decisions", "x", "research"] as const) {
      expect(planLimitMet(record(), usage({ meters: [{ kind, used: 10, max: 10, usedUp: true }] }), null, step, NOW), `${kind}: the popup says nothing of it`).toBe(false);
    }
    const flat = planStep(usage(), [PLANS[0]!, { tier: "pro", amount: 4900, allowances: sizes({ memoryMb: 4096 }) }]);
    expect(planLimitMet(record(), usage({ meters: [{ kind: "computerHours", used: 10, max: 10 }] }), null, flat, NOW), "hours the next plan doesn't raise").toBe(false);
  });

  it("says what the next plan raises, each with the catalog's number, and its price", () => {
    expect(upgradePopupView(usage(), PLANS, null)).toEqual({ tier: "pro", title: "Give your bots more room with Pro",
      points: ["4 GB of memory and 2 CPUs, so more bots can work at once", "2 cloud desktops running at once", "50 cloud desktop hours a month", "Storage that grows to 100 GB"],
      price: "$49 a month. Today you pay only for the rest of this month.", action: "Upgrade to Pro" });
  });

  it("leaves out what the next plan doesn't raise, and says nothing at all without the catalog", () => {
    const same = [PLANS[0]!, { tier: "pro", amount: 4900, allowances: sizes({ memoryMb: 4096 }) }];
    expect(upgradePopupView(usage(), same)?.points).toEqual(["4 GB of memory, so more bots can work at once"]);
    const room = { id: "r", cause: { kind: "memory" as const, waits: 1, waitMinutes: 2, stopped: 0 }, plan: { tier: "pro" as const, amount: 4900, memoryMb: 4096, fromMemoryMb: 2048, diskGb: 100, fromDiskGb: 10 } };
    expect(upgradePopupView(usage(), [])).toBeNull();
    expect(upgradePopupView(usage(), null, room), "the catalog still loading, an organization's desktop, an app without one").toBeNull();
    expect(upgradePopupView(usage(), undefined, room)).toBeNull();
    expect(upgradePopupView(usage(), [PLANS[0]!, { tier: "pro", amount: 4900, allowances: sizes({}) }]), "nothing is bigger").toBeNull();
  });

  it("is for nobody on the top plan, where the app can't move plans itself, or in a free trial", () => {
    expect(upgradePopupView(usage({ tier: "max", upgrades: [] }), PLANS)).toBeNull();
    expect(upgradePopupView(usage({ tier: "team", upgrades: [] }), PLANS)).toBeNull();
    expect(upgradePopupView(null, PLANS)).toBeNull();
    expect(upgradePopupView(usage({ trialEndsAt: NOW + 5 * DAY }), PLANS, null, NOW)).toBeNull();
    expect(upgradePopupView(usage({ trialEndsAt: NOW - 90 * DAY }), PLANS, null, NOW), "an old trial end on a paying account's record").not.toBeNull();
  });

  it("never words a trial, a guarantee, a refund, a discount, a yearly price or a speed-up", () => {
    const view = upgradePopupView(usage(), PLANS, null)!;
    expect([view.title, ...view.points, view.price, view.action].join(" ")).not.toMatch(/trial|guarantee|refund|money|discount|free|year|% off|hurry|only today|faster/i);
  });
});

describe("what it keeps in the workspace record", () => {
  it("one entry for when it was shown, replaced each time, with whatever else is saved in the same write", () => {
    const before = record(["met-chief", `cloud-popup-s${NOW - 20 * DAY}`]);
    expect(cloudPopupPatch(before, NOW)).toEqual({ onboarding: { hintsSeen: ["met-chief", `cloud-popup-s${NOW}`] } });
    expect(cloudPopupPatch(before, NOW, { off: true, also: ["cloud-offer-2026-12"] })?.onboarding.hintsSeen).toEqual(["met-chief", `cloud-popup-s${NOW}`, CLOUD_POPUP_OFF, "cloud-offer-2026-12"]);
    expect(cloudPopupPatch(record([`cloud-popup-s${NOW - 1_000}`]), NOW), "said a moment ago").toBeNull();
    expect(cloudPopupPatch(record([`cloud-popup-s${NOW - 1_000}`]), NOW, { off: true })?.onboarding.hintsSeen, "never is always written").toEqual([`cloud-popup-s${NOW}`, CLOUD_POPUP_OFF]);
    expect(`cloud-popup-s${NOW}`.length).toBeLessThanOrEqual(60);
  });
});

describe("what it keeps in the page's own storage", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("the same time and Don't show again, so a save the server refuses never brings it back at every launch", () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
    const unsaved = record(["met-chief"]);
    vi.useFakeTimers({ now: NOW + 400 * DAY, toFake: ["Date"] });
    expect(withCloudPopupHere(unsaved)).toBe(unsaved);
    rememberCloudPopupHere(NOW);
    expect(cloudPopupRest({ record: withCloudPopupHere(unsaved), now: NOW + DAY, since: NOW - 400 * DAY }, "none")).toBe("shown");
    expect(cloudPopupRest({ record: withCloudPopupHere(unsaved), now: NOW + 14 * DAY, since: NOW - 400 * DAY }, "none")).toBeNull();
    rememberCloudPopupHere(NOW + 14 * DAY, true); rememberCloudPopupHere(NOW + 15 * DAY);
    expect(cloudPopupRest({ record: withCloudPopupHere(unsaved), now: NOW + 400 * DAY, since: NOW - 400 * DAY }, "none"), "never is kept across later saves").toBe("off");
    expect(withCloudPopupHere(undefined), "nothing is made of a record that hasn't loaded").toBeUndefined();
    vi.setSystemTime(NOW);
    kept.set("openmausbot.cloudPopup.v1", JSON.stringify({ shown: NOW + 365 * DAY, off: false }));
    expect(withCloudPopupHere(unsaved)?.hintsSeen, "a showing dated ahead is dated now, for good").toContain(`cloud-popup-s${NOW}`);
    expect(JSON.parse(kept.get("openmausbot.cloudPopup.v1")!)).toEqual({ shown: NOW, off: false });
  });

  it("reads as nothing where storage is blocked or holds something else", () => {
    const unsaved = record();
    expect(withCloudPopupHere(unsaved)).toBe(unsaved);
    vi.stubGlobal("localStorage", { getItem: () => "{not json", setItem: () => { throw new Error("blocked"); } });
    expect(withCloudPopupHere(unsaved)).toBe(unsaved);
    expect(() => rememberCloudPopupHere(NOW)).not.toThrow();
  });
});

it("its buttons carry sources of their own, which main lets through", () => {
  expect(CHECKOUT_SOURCES).toContain(CLOUD_POPUP_SOURCE); expect(CLOUD_SOURCES).toContain(CLOUD_POPUP_SOURCE);
  expect(UPGRADE_SOURCES).toContain(UPGRADE_POPUP_SOURCE);
  expect(CLOUD_SOURCES, "the page's list is main's").toEqual([...CHECKOUT_SOURCES]);
});
