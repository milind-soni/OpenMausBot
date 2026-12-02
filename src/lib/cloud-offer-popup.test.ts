import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import type { CloudOffer, CloudOfferPlan } from "../../electron/cloud-home.mjs";
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
import { track } from "@/lib/analytics";
import { setLocale } from "@/lib/i18n";
import { CLOUD_OFFER_CAMPAIGN, cloudOfferFor, cloudOfferView, reportCloudOffer, type CloudOfferFacts } from "./cloud-offer-popup";

afterEach(() => { setLocale("en"); vi.clearAllMocks(); });

const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 2);
const signedOut: CloudAccountState = { status: "signed-out" };
const free: CloudAccountState = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } };
const paid = (tier = "pro", extra: Partial<CloudAccountState> = {}): CloudAccountState =>
  ({ ...free, entitlement: { plan: "pro", tier, status: "active", expiresAt: NOW + 30 * DAY, version: 2 }, ...extra });
const facts = (more: Partial<CloudOfferFacts> = {}): CloudOfferFacts =>
  ({ here: true, sold: true, branded: false, organization: false, team: false, promotions: true, account: signedOut, ...more });

describe("who is offered MausBot Cloud", () => {
  it("someone with no plan: signed out, or signed in on the free plan", () => {
    expect(cloudOfferFor(facts())).toBe(true);
    expect(cloudOfferFor(facts({ account: free }))).toBe(true);
  });

  it("never anyone with a plan: their own, one billed by the App Store or Google Play (the same active plan to this app), a trial, or one being bought", () => {
    expect(cloudOfferFor(facts({ account: paid() })), "a plan of their own").toBe(false);
    expect(cloudOfferFor(facts({ account: paid("starter") })), "a store-billed plan arrives as the same active entitlement").toBe(false);
    expect(cloudOfferFor(facts({ account: paid("pro", { trial: { state: "active", tier: "pro", endsAt: NOW + DAY, amount: 4900, chargeAt: NOW + DAY, holdUntil: null, deleteAt: null, keep: "none" } }) })), "a trial").toBe(false);
    expect(cloudOfferFor(facts({ account: { ...free, checkout: { plan: "pro", startedAt: NOW } } })), "a checkout open").toBe(false);
    expect(cloudOfferFor(facts({ account: { ...free, purchase: { tier: "pro" } } as CloudAccountState })), "paid, being set up").toBe(false);
  });

  it("never a team's members or anyone whose team pays: a team listed, a team plan, an invitation", () => {
    expect(cloudOfferFor(facts({ account: { ...free, teams: [{ id: "t", name: "Acme", role: "member", machine: null }] } }))).toBe(false);
    expect(cloudOfferFor(facts({ account: paid("team") }))).toBe(false);
    expect(cloudOfferFor(facts({ account: { ...free, landing: { teamId: "t" } } })), "invited into a team").toBe(false);
    expect(cloudOfferFor(facts({ team: true })), "a Team Cloud's page").toBe(false);
  });

  it("never on a Cloud's own page, a server's, client mode, a desktop that doesn't sell Cloud, a branded build, an organization's desktop, or with promotional messages off", () => {
    expect(cloudOfferFor(facts({ here: false }))).toBe(false);
    expect(cloudOfferFor(facts({ sold: false }))).toBe(false);
    expect(cloudOfferFor(facts({ branded: true }))).toBe(false);
    expect(cloudOfferFor(facts({ organization: true }))).toBe(false);
    expect(cloudOfferFor(facts({ promotions: false }))).toBe(false);
  });

  it("never an account with a server or computer of its own on it: a server plan, which the Admin calls free", () => {
    const server = { id: "s1", name: "Home server", color: null, role: "owner" as const, tier: null, runsOn: "server" as const, status: "ready" as const, origin: null, teamId: null, primary: false, managed: false };
    expect(cloudOfferFor(facts({ account: { ...free, clouds: [server] } }))).toBe(false);
    expect(cloudOfferFor(facts({ account: { ...free, clouds: [{ ...server, status: "ended" as const }] } })), "ended too: it was theirs").toBe(false);
  });

  it("a plan that can't be checked now is no offer (asked again on a later launch); a sign-in or answer not in yet is a wait", () => {
    for (const account of [{ status: "unavailable" }, { status: "reauth-required" }, { status: "signed-out", message: "restore-removed" }] as CloudAccountState[])
      expect(cloudOfferFor(facts({ account })), JSON.stringify(account)).toBe(false);
    expect(cloudOfferFor(facts({ account: null })), "main hasn't told yet").toBeNull();
    expect(cloudOfferFor(facts({ account: { status: "signed-out", message: "restoring" } })), "restoring the sign-in").toBeNull();
    expect(cloudOfferFor(facts({ account: { status: "connecting" } }))).toBeNull();
    expect(cloudOfferFor(facts({ sold: null }))).toBeNull();
    expect(cloudOfferFor(facts({ organization: null }))).toBeNull();
  });
});

describe("its price lines, only from the Admin's offer", () => {
  const plan = (tier: string, amount: number, credit?: number, more: Partial<CloudOfferPlan> = {}): CloudOfferPlan =>
    ({ tier, amount, ...(credit ? { allowances: { cpus: 1, memoryMb: 1024, diskGb: 10, maxDiskGb: 10, computers: 1, computerHours: 10, voiceCharacters: 1, claudeCreditUsdPerMonth: credit, claudeCreditFirstMonthOnly: true } } : {}), ...more });
  const offer = (plans: CloudOfferPlan[], more: Partial<CloudOffer> = {}): CloudOffer => ({ plans, recommended: plans[0]!.tier, ...more });

  it("the cheapest plan for one person, and the first month's Claude credit when that plan includes some", () => {
    expect(cloudOfferView(offer([plan("pro", 4900, 5), plan("starter", 1500, 3), plan("max", 9900, 10), plan("team", 1000)])))
      .toEqual({ price: "Plans from $15 a month", credit: true });
    expect(cloudOfferView(offer([plan("starter", 1450), plan("pro", 4900, 5)])), "cents, and no credit on the plan it quotes").toEqual({ price: "Plans from $14.50 a month", credit: false });
    expect(cloudOfferView(offer([plan("starter", 1500, undefined, { trialDays: 7 })], { creditUsd: 5 })), "a trial's credit").toEqual({ price: "Plans from $15 a month", credit: true });
  });

  it("a first-month-only credit isn't promised to a signed-in account that had a plan before; signed out or never paid, it is", () => {
    const sold = offer([plan("starter", 1500, 3)]);
    const ended = { id: "c1", name: "My Cloud", color: null, role: "owner" as const, tier: "pro", runsOn: "cloud" as const, status: "ended" as const, origin: null, teamId: null, primary: true, managed: true };
    expect(cloudOfferView(sold, signedOut).credit).toBe(true);
    expect(cloudOfferView(sold, free).credit, "never paid").toBe(true);
    expect(cloudOfferView(sold, { ...free, clouds: [ended] }).credit, "a Cloud of theirs that ended").toBe(false);
    expect(cloudOfferView(sold, { ...free, lastPlan: { tier: "pro", active: false } }).credit, "a plan last verified").toBe(false);
    const monthly = offer([{ ...plan("starter", 1500, 3), allowances: { ...plan("starter", 1500, 3).allowances!, claudeCreditFirstMonthOnly: undefined } }]);
    expect(cloudOfferView(monthly, { ...free, clouds: [ended] }).credit, "every month: theirs too").toBe(true);
  });

  it("no offer (unreadable, offline) or nothing sold to one person: no price line and no credit line", () => {
    expect(cloudOfferView(null)).toEqual({ price: null, credit: false });
    expect(cloudOfferView(undefined)).toEqual({ price: null, credit: false });
    expect(cloudOfferView(offer([plan("team", 4000, 5), plan("business", 9900)]))).toEqual({ price: null, credit: false });
  });

  it("in the person's language", () => {
    setLocale("pt-br");
    expect(cloudOfferView(offer([plan("starter", 1500, 3)])).price).toBe("Planos a partir de $15 por mês");
  });
});

it("counts shown, clicked and dismissed under its campaign, and nothing else", () => {
  expect(CLOUD_OFFER_CAMPAIGN).toBe("cloud-offer-2026-12");
  for (const action of ["shown", "clicked", "dismissed"] as const) reportCloudOffer(action);
  expect(vi.mocked(track).mock.calls).toEqual([
    ["cloud_offer_popup", { action: "shown", campaign: "cloud-offer-2026-12" }],
    ["cloud_offer_popup", { action: "clicked", campaign: "cloud-offer-2026-12" }],
    ["cloud_offer_popup", { action: "dismissed", campaign: "cloud-offer-2026-12" }],
  ]);
});

it("speaks in each pack's own register: du in German, 你 in Traditional Chinese, 해요 in Korean, lower-case ty forms in Polish", async () => {
  const { readFileSync } = await import("node:fs");
  const pack = (code: string) => Object.entries(JSON.parse(readFileSync(`src/locales/${code}.json`, "utf8")) as Record<string, string>)
    .filter(([key]) => key.startsWith("cloudOffer.")).map(([, text]) => text);
  for (const text of pack("de")) expect(text, text).not.toMatch(/\b(Sie|Ihr|Ihre|Ihnen|Lassen)\b/);
  for (const text of pack("zh-tw")) expect(text, text).not.toContain("您");
  for (const text of pack("ko")) expect(text, text).not.toMatch(/니다$/);
  for (const text of pack("pl")) expect(text.replace(/^\S+/, ""), text).not.toMatch(/(Twoje|Twoich|Ciebie|Ci)(?![\p{L}])/u);
});
