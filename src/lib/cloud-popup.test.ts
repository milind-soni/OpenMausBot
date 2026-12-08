import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudOfferPlan, CloudPlanAllowances, CloudUsage } from "../../electron/cloud-home.mjs";
import { CHECKOUT_SOURCES, UPGRADE_SOURCES } from "../../electron/cloud-account.mjs";
import { CLOUD_SOURCES } from "@/lib/cloud-plan";
import { setLocale } from "@/lib/i18n";
import type { OnboardingStatus } from "@/lib/onboarding";
import { CLOUD_POPUP_OFF, CLOUD_POPUP_RULES, CLOUD_POPUP_SOURCE, cloudPopupPatch, cloudPopupRest, firstUsedAt, planLimitMet, rememberCloudPopupHere, UPGRADE_POPUP_SOURCE, upgradePopupView, withCloudPopupHere } from "./cloud-popup";

const DAY = 86_400_000, NOW = new Date(2026, 11, 9, 12).getTime(), TODAY = Math.floor(NOW / DAY);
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

  it("then at most once in fourteen days, and never after Don't show again", () => {
    const rest = (hints: string[], now = NOW) => cloudPopupRest({ record: record(hints), now, since: NOW - 400 * DAY }, "none");
    expect(rest([`cloud-popup-s${TODAY}`])).toBe("shown");
    expect(rest([`cloud-popup-s${TODAY}`], NOW + 14 * DAY), "only the day is kept, so never an hour short of fourteen days").toBe("shown");
    expect(rest([`cloud-popup-s${TODAY}`], NOW + 15 * DAY)).toBeNull();
    expect(rest([`cloud-popup-s${TODAY - 30}`, CLOUD_POPUP_OFF])).toBe("off");
    expect(rest([CLOUD_POPUP_OFF], NOW + 400 * DAY)).toBe("off");
  });

  it("an earlier release's one-time popup counts as shown today, once: it comes back only after the full rest", () => {
    expect(cloudPopupRest({ record: record(), now: NOW, since: NOW - 400 * DAY, seenBefore: true }, "none")).toBe("adopt");
    const adopted = record(cloudPopupPatch(record(), NOW, { also: ["cloud-offer-2026-12"] })!.onboarding.hintsSeen);
    expect(cloudPopupRest({ record: adopted, now: NOW + DAY, since: NOW - 400 * DAY, seenBefore: true }, "none")).toBe("shown");
    expect(cloudPopupRest({ record: adopted, now: NOW + 15 * DAY, since: NOW - 400 * DAY, seenBefore: true }, "none")).toBeNull();
  });

  it("reads first use from the welcome's end or the oldest conversation, whichever is earlier", () => {
    expect(firstUsedAt(record([], { completedAt: "2026-12-01T10:00:00.000Z" }), [])).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
    expect(firstUsedAt(record([], { completedAt: "2026-12-01T10:00:00.000Z" }), [{ tasks: [{ createdAt: 5_000 }, {}] }, {}])).toBe(5_000);
    expect(firstUsedAt(record(), [{ tasks: [{}] }])).toBeNull();
    expect(firstUsedAt(undefined, [])).toBeNull();
  });
});

describe("when it comes to someone who pays for a plan", () => {
  it("after seven days of using the Cloud, or as soon as a limit was met", () => {
    const rest = (since: number | null, limitMet = false) => cloudPopupRest({ record: record(), now: NOW, since, limitMet }, "plan");
    expect(rest(NOW - 6 * DAY)).toBe("early");
    expect(rest(NOW - 7 * DAY)).toBeNull();
    expect(rest(null)).toBe("early");
    expect(rest(NOW - DAY, true)).toBeNull();
    expect(rest(null, true)).toBeNull();
    expect(cloudPopupRest({ record: record([`cloud-popup-s${TODAY - 3}`]), now: NOW, since: NOW - 30 * DAY, limitMet: true }, "plan"), "still once in fourteen days").toBe("shown");
  });

  it("a limit was met: a chat's upgrade card was shown, the Cloud is short on room, or an allowance is at 80%", () => {
    expect(planLimitMet(record(), usage(), null)).toBe(false);
    expect(planLimitMet(record([`upc-wait-s${TODAY - 2}`]), usage(), null)).toBe(true);
    expect(planLimitMet(record(), usage(), { id: "r", cause: { kind: "disk", usedGb: 9, capGb: 10 }, tip: true })).toBe(true);
    expect(planLimitMet(record(), usage({ meters: [{ kind: "computerHours", used: 8, max: 10 }] }), null)).toBe(true);
  });

  it("says what the next plan raises, each with the catalog's number, and its price", () => {
    expect(upgradePopupView(usage(), PLANS, null, NOW)).toEqual({ tier: "pro", title: "Give your bots more room with Pro",
      points: ["4 GB of memory and 2 CPUs, so more bots can work at once", "2 cloud desktops running at once", "50 cloud desktop hours a month", "Storage that grows to 100 GB"],
      price: "$49 a month. Today you pay only for the rest of this month.", action: "Upgrade to Pro" });
  });

  it("leaves out what the next plan doesn't raise, and says nothing at all without the catalog's numbers", () => {
    const same = [PLANS[0]!, { tier: "pro", amount: 4900, allowances: sizes({ memoryMb: 4096 }) }];
    expect(upgradePopupView(usage(), same)?.points).toEqual(["4 GB of memory, so more bots can work at once"]);
    expect(upgradePopupView(usage(), [])).toBeNull();
    expect(upgradePopupView(usage(), null)).toBeNull();
    expect(upgradePopupView(usage(), [PLANS[0]!, { tier: "pro", amount: 4900, allowances: sizes({}) }]), "nothing is bigger").toBeNull();
  });

  it("is for nobody on the top plan or where the app can't move plans itself", () => {
    expect(upgradePopupView(usage({ tier: "max", upgrades: [] }), PLANS)).toBeNull();
    expect(upgradePopupView(usage({ tier: "team", upgrades: [] }), PLANS)).toBeNull();
    expect(upgradePopupView(null, PLANS)).toBeNull();
  });

  it("never words a guarantee, a refund, a discount, a trial or a yearly price", () => {
    const view = upgradePopupView(usage(), PLANS, null, NOW)!;
    expect([view.title, ...view.points, view.price, view.action].join(" ")).not.toMatch(/guarantee|refund|money|discount|free|year|% off|hurry|only today/i);
  });
});

describe("what it keeps in the workspace record", () => {
  it("one entry for the day it was shown, replaced each time, with whatever else is saved in the same write", () => {
    const before = record(["met-chief", `cloud-popup-s${TODAY - 20}`]);
    expect(cloudPopupPatch(before, NOW)).toEqual({ onboarding: { hintsSeen: ["met-chief", `cloud-popup-s${TODAY}`] } });
    expect(cloudPopupPatch(before, NOW, { off: true, also: ["cloud-offer-2026-12"] })?.onboarding.hintsSeen).toEqual(["met-chief", `cloud-popup-s${TODAY}`, CLOUD_POPUP_OFF, "cloud-offer-2026-12"]);
    expect(cloudPopupPatch(record([`cloud-popup-s${TODAY}`]), NOW), "said already").toBeNull();
  });
});

describe("what it keeps in the page's own storage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the same day and Don't show again, so a save the server refuses never brings it back at every launch", () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
    const unsaved = record(["met-chief"]);
    expect(withCloudPopupHere(unsaved)).toBe(unsaved);
    rememberCloudPopupHere(NOW);
    expect(cloudPopupRest({ record: withCloudPopupHere(unsaved), now: NOW + DAY, since: NOW - 400 * DAY }, "none")).toBe("shown");
    expect(cloudPopupRest({ record: withCloudPopupHere(unsaved), now: NOW + 15 * DAY, since: NOW - 400 * DAY }, "none")).toBeNull();
    rememberCloudPopupHere(NOW + 15 * DAY, true); rememberCloudPopupHere(NOW + 16 * DAY);
    expect(cloudPopupRest({ record: withCloudPopupHere(unsaved), now: NOW + 400 * DAY, since: NOW - 400 * DAY }, "none"), "never is kept across later saves").toBe("off");
    expect(withCloudPopupHere(undefined), "nothing is made of a record that hasn't loaded").toBeUndefined();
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
