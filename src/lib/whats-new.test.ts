import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import type { CloudOffer } from "../../electron/cloud-home.mjs";
import type { CloudListEntry } from "../../electron/cloud-list.mjs";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
import { track } from "@/lib/analytics";
import { setLocale } from "@/lib/i18n";
import { WHATS_NEW_NOTICE } from "@/lib/notices";
import { newCloudUrl, reportWhatsNew, serverSetupHere, startTeamUrl, togetherSlideDue, WHATS_NEW_SOURCES, whatsNewAudience, whatsNewCarousel, whatsNewSlides, whatsNewView, type WhatsNewView } from "./whats-new";

const DAY = 86_400_000, NOW = Date.UTC(2026, 10, 12);
const OFFER: CloudOffer = { recommended: "pro", refundDays: 14, plans: [
  { tier: "starter", label: "Starter", amount: 1500 }, { tier: "pro", label: "Pro", amount: 4900 }, { tier: "max", label: "Max", amount: 9900 },
  { tier: "team", label: "Team", amount: 4000, trialDays: 3 },
] };
const free: CloudAccountState = { status: "connected", account: { id: "a", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } };
const onPlan = (tier: string, extra: Partial<CloudAccountState> = {}): CloudAccountState =>
  ({ ...free, entitlement: { plan: "pro", tier, status: "active", expiresAt: NOW + 30 * DAY, version: 2 }, ...extra });
const listed = (patch: Partial<CloudListEntry>): CloudListEntry => ({ id: "c1", name: "My Cloud", color: null, role: "owner", tier: "pro", runsOn: "cloud", status: "ready",
  origin: "https://omb-c1.fly.dev", teamId: null, primary: true, managed: true, ...patch });
const team = { id: "t1", name: "Design Studio", role: "member" as const, machine: null };
const running = { state: "active" as const, tier: "pro", endsAt: NOW + DAY, amount: 4900, chargeAt: NOW + DAY, holdUntil: null, deleteAt: null, keep: "none" as const };

beforeEach(() => { setLocale("en"); vi.mocked(track).mockClear(); });

describe("who sees which slides", () => {
  it("no Cloud plan: the new Cloud, then Team; signed out or signed in with none, an ended Cloud of their own included", () => {
    for (const account of [{ status: "signed-out" } as CloudAccountState, free, { ...free, clouds: [listed({ status: "ended" })] },
      { ...free, clouds: [listed({ runsOn: "server", managed: false, tier: null })] }, { ...free, trial: { ...running, state: "ended" as const } }]) {
      expect(whatsNewAudience(account), JSON.stringify(account)).toBe("none");
      expect(whatsNewSlides(whatsNewAudience(account))).toEqual(["pro", "team"]);
    }
  });

  it("a Cloud plan of their own, in no team: the Team slide only, a trial on a personal plan included", () => {
    for (const account of [onPlan("starter"), onPlan("personal"), onPlan("pro"), onPlan("max"), onPlan("pro", { trial: running }), onPlan("pro", { clouds: [listed({})] })]) {
      expect(whatsNewAudience(account), JSON.stringify(account.entitlement)).toBe("own");
      expect(whatsNewSlides("own")).toEqual(["team"]);
    }
  });

  it("anyone in a team, owner or member, sees nothing: a team listed, a Team or Business plan, or a team's Cloud in the list", () => {
    const cases: CloudAccountState[] = [
      { ...free, teams: [team] }, { ...free, teams: [{ ...team, role: "owner" }] }, onPlan("pro", { teams: [team] }),
      onPlan("team"), onPlan("business"), { ...onPlan("team"), entitlement: { plan: "pro", tier: "team", status: "inactive", expiresAt: null, version: 3 } },
      { ...free, clouds: [listed({ teamId: "t1", tier: "team", role: "member", primary: false })] },
      onPlan("team", { trial: { ...running, tier: "team" } }),
    ];
    for (const account of cases) {
      expect(whatsNewAudience(account), JSON.stringify(account)).toBe("team");
      expect(whatsNewSlides(whatsNewAudience(account))).toEqual([]);
    }
  });

  it("nothing while a payment is linked or needs attention, a checkout or another Cloud is being bought, or the plan can't be checked", () => {
    const cases: CloudAccountState[] = [
      { ...free, purchase: { state: "confirming" } }, { ...free, entitlement: { plan: "pro", tier: "pro", status: "inactive", expiresAt: null, version: 3 } },
      { ...free, checkout: { plan: "pro", startedAt: NOW } }, { ...free, clouds: [listed({ status: "checkout" })] },
      { ...free, clouds: [listed({ status: "payment_problem" })] },
      { status: "unavailable", lastPlan: { tier: "pro", active: true } }, { status: "reauth-required", message: "expired", lastPlan: { tier: "pro", active: true } },
      { status: "reauth-required", message: "access-ended" }, { status: "signed-out", message: "restore-removed" },
    ];
    for (const account of cases) expect(whatsNewAudience(account), JSON.stringify(account)).toBe("other");
    expect(whatsNewSlides("other")).toEqual([]);
  });

  it("waits while the sign-in is restored or connects", () => {
    for (const account of [null, { status: "signed-out", message: "restoring" }, { status: "connecting" }] as const) {
      expect(whatsNewAudience(account as CloudAccountState | null)).toBeNull();
      expect(whatsNewView(account as CloudAccountState | null, OFFER)).toBe("loading");
    }
    expect(whatsNewSlides(null)).toEqual([]);
  });
});

describe("the slides' plans, from the Admin's offer", () => {
  it("names each plan with its price in the offer's numbers: Pro's money-back, Team's free trial", () => {
    expect(whatsNewView({ status: "signed-out" }, OFFER)).toEqual({ slides: ["pro", "team"], audience: "none", signedIn: false, staging: false,
      plans: { pro: { name: "Pro", terms: "Pro · $49/month + tax · 14-day money-back" }, team: { name: "Team", terms: "Free for 3 days, then $40/month + tax" } } });
    const oneDay: CloudOffer = { ...OFFER, plans: OFFER.plans.map(plan => (plan.tier === "team" ? { ...plan, trialDays: 1 } : plan)) };
    expect((whatsNewView({ status: "signed-out" }, oneDay) as WhatsNewView).plans.team?.terms).toBe("Free for 1 day, then $40/month + tax");
    const priced: CloudOffer = { ...OFFER, refundDays: undefined, plans: OFFER.plans.map(plan => ({ ...plan, amount: plan.amount + 1000, trialDays: undefined })) };
    expect(whatsNewView(onPlan("pro", { staging: true }), priced)).toEqual({ slides: ["team"], audience: "own", signedIn: true, staging: true,
      plans: { team: { name: "Team", terms: "Team · $50/month + tax" } } });
  });

  it("leaves out a slide whose plan isn't sold, and shows nothing when neither is; waits for the offer, and offline waits for a later launch", () => {
    const noTeam = { ...OFFER, plans: OFFER.plans.filter(plan => plan.tier !== "team") };
    expect((whatsNewView(free, noTeam) as WhatsNewView).slides).toEqual(["pro"]);
    expect((whatsNewView(free, { ...OFFER, plans: OFFER.plans.filter(plan => plan.tier !== "pro") }) as WhatsNewView).slides).toEqual(["team"]);
    expect(whatsNewView(onPlan("pro"), noTeam)).toBe("none");
    expect(whatsNewView(free, undefined)).toBe("loading");
    expect(whatsNewView(free, null)).toBe("none");
    expect(whatsNewView(onPlan("team"), OFFER)).toBe("none");
    expect(whatsNewView(onPlan("team"), undefined), "nothing to wait for in a team").toBe("none");
  });
});

describe("the funnel", () => {
  it("each slide's links carry its own source tag, to the Cloud website or the staging Admin's", () => {
    expect(WHATS_NEW_SOURCES).toEqual({ pro: "app_whats_new_pro", team: "app_whats_new_team" });
    expect(newCloudUrl()).toBe("https://cloud.openmausbot.com/cloud?src=app_whats_new_pro");
    expect(startTeamUrl()).toBe("https://cloud.openmausbot.com/pro/buy?plan=team&src=app_whats_new_team");
    expect(newCloudUrl(true)).toBe("https://omb-cloud-staging.fly.dev/cloud?src=app_whats_new_pro");
    expect(startTeamUrl(true)).toBe("https://omb-cloud-staging.fly.dev/pro/buy?plan=team&src=app_whats_new_team");
    for (const tag of Object.values(WHATS_NEW_SOURCES)) expect(tag, "the Admin's tag form").toMatch(/^[a-z0-9_]{1,32}$/);
  });

  it("counts each step with its slide, who it was for and the campaign; never an email, a name or an address", () => {
    expect(WHATS_NEW_NOTICE).toBe("whats-new-2026-12");
    reportWhatsNew("seen", "pro", { audience: "none", signedIn: false });
    reportWhatsNew("start_team", "team", { audience: "own", signedIn: true });
    reportWhatsNew("invite", "team", { audience: "other", signedIn: false, team: { kind: "invite", url: "https://x.test/team/t1/people" } });
    reportWhatsNew("set_up_server", "server", { audience: "other", signedIn: false });
    reportWhatsNew("got_it", "together", { audience: "other", signedIn: true });
    reportWhatsNew("next", "team", { audience: "other", signedIn: false }, "whats-new-2026-11");
    expect(vi.mocked(track).mock.calls).toEqual([
      ["whats_new", { action: "seen", slide: "pro", audience: "no_plan", signed_in: false, campaign: WHATS_NEW_NOTICE }],
      ["whats_new", { action: "start_team", slide: "team", audience: "own_plan", signed_in: true, campaign: WHATS_NEW_NOTICE }],
      ["whats_new", { action: "invite", slide: "team", audience: "team_admin", signed_in: false, campaign: WHATS_NEW_NOTICE }],
      ["whats_new", { action: "set_up_server", slide: "server", audience: "other", signed_in: false, campaign: WHATS_NEW_NOTICE }],
      ["whats_new", { action: "got_it", slide: "together", audience: "other", signed_in: true, campaign: WHATS_NEW_NOTICE }],
      ["whats_new", { action: "next", slide: "team", audience: "other", signed_in: false, campaign: "whats-new-2026-11" }],
    ]);
  });

  it("the sponsor's slide is also counted on modelgo_offer, as its corner card is, with the What's new campaign", () => {
    for (const action of ["seen", "next", "get_key", "add_key", "not_now", "close"] as const) reportWhatsNew(action, "modelgo", { audience: "none", signedIn: false });
    expect(vi.mocked(track).mock.calls.filter(([event]) => event === "modelgo_offer")).toEqual(
      ["shown", "get_key", "add_key", "not_now", "close"].map(action => ["modelgo_offer", { action, place: "popup", campaign: WHATS_NEW_NOTICE }]));
  });
});

describe("the slides: your own server, the sponsor's, the Cloud and Team, then the notice of the bots together", () => {
  const start = (inApp = false) => ({ kind: "start" as const, inApp, url: "https://cloud.openmausbot.com/pro/buy?plan=team&src=app_whats_new_teams" });
  const invite = { kind: "invite" as const, url: "https://cloud.openmausbot.com/team/t1/people?invite=1" };
  const carousel = (extra: Partial<Parameters<typeof whatsNewCarousel>[0]> = {}) =>
    whatsNewCarousel({ plans: whatsNewView({ status: "signed-out" }, OFFER), team: start(), server: true, modelgo: false, addKey: true, ...extra });
  const slides = (extra: Partial<Parameters<typeof whatsNewCarousel>[0]> = {}) => (carousel(extra) as WhatsNewView).slides;

  it("no plan on this computer's page: your own server, the new Cloud and Team, the plans with their terms", () => {
    const view = carousel() as WhatsNewView;
    expect(view.slides).toEqual(["server", "pro", "team"]);
    expect(view.team).toEqual({ kind: "start", inApp: false });
    expect(view.plans).toEqual({ pro: { name: "Pro", terms: "Pro · $49/month + tax · 14-day money-back" }, team: { name: "Team", terms: "Free for 3 days, then $40/month + tax" } });
    expect(view.audience).toBe("none"); expect(view.addKey).toBe(true);
  });

  it("the sponsor's slide comes after your own server and before the plans, where its card would show", () => {
    expect(slides({ modelgo: true })).toEqual(["server", "modelgo", "pro", "team"]);
    expect(slides({ modelgo: true, server: false, plans: "none", team: null })).toEqual(["modelgo"]);
    expect((carousel({ modelgo: true, addKey: false }) as WhatsNewView).addKey, "someone who can't save a key here").toBe(false);
  });

  it("a plan of one's own: Team in the app's own Add a Cloud; the Cloud's dated news is gone", () => {
    const view = carousel({ plans: whatsNewView(onPlan("pro"), OFFER), team: start(true) }) as WhatsNewView;
    expect(view.slides).toEqual(["server", "team"]); expect(view.team).toEqual({ kind: "start", inApp: true }); expect(view.audience).toBe("own");
  });

  it("in a team: no plan slide and no team news, never a button that sells", () => {
    const view = carousel({ plans: "none", team: { kind: "got-it" } }) as WhatsNewView;
    expect(view.slides).toEqual(["server"]);
    expect(view.team).toBeUndefined(); expect(view.plans).toEqual({});
  });

  it("a Team Cloud's Owner or Admin on its page in a browser: Invite your team, with no price", () => {
    const view = carousel({ plans: "none", team: invite, server: false }) as WhatsNewView;
    expect(view.slides).toEqual(["team"]); expect(view.team).toEqual(invite); expect(view.plans).toEqual({});
  });

  it("a page that sells no plan (a browser): Team on the website at the listed price, and no server slide", () => {
    const view = carousel({ plans: "none", staging: true, server: false }) as WhatsNewView;
    expect(view.slides).toEqual(["team"]);
    expect(view.plans).toEqual({ team: { name: "Team", terms: "$40 a month for 2 people, $12 for each extra person." } });
    expect(view.audience).toBe("other"); expect(view.staging).toBe(true);
  });

  it("nothing for this page: none, so What's new is not owed here and stays for a page that has a slide", () => {
    expect(carousel({ plans: "none", team: null, server: false })).toBe("none");
    expect(carousel({ plans: "none", team: { kind: "got-it" }, server: false })).toBe("none");
  });

  it("an organization's desktop: no team slide of any kind; your own server still", () => {
    expect(slides({ plans: "none", team: null })).toEqual(["server"]);
  });

  it("an offer that sells no Team plan drops the Team slide; one not read keeps it at the listed price", () => {
    const noTeam = { ...OFFER, plans: OFFER.plans.filter(plan => plan.tier !== "team") };
    expect(slides({ plans: whatsNewView(free, noTeam), teamSold: false })).toEqual(["server", "pro"]);
    expect(slides({ plans: "none", teamSold: undefined })).toEqual(["server", "team"]);
    expect(slides({ plans: "none", team: invite, teamSold: false }), "inviting needs no plan to sell").toEqual(["server", "team"]);
  });

  it("the notice of the bots together comes last", () => {
    expect(slides({ plans: "none", team: { kind: "got-it" }, together: true })).toEqual(["server", "together"]);
    expect(slides({ plans: whatsNewView(onPlan("pro"), OFFER), team: start(true), modelgo: true, together: true })).toEqual(["server", "modelgo", "team", "together"]);
  });

  it("waits while the plan slides are read", () => {
    expect(carousel({ plans: "loading" })).toBe("loading");
  });
});

describe("your own server's slide: where its setup is", () => {
  it("this computer's page of a desktop app that has the setup; never another page, a browser or an app without it", () => {
    try {
      vi.stubGlobal("window", { ogb: { serverInstall: {} } });
      expect(serverSetupHere(true)).toBe(true);
      expect(serverSetupHere(false), "another place's page, or a remote client").toBe(false);
      vi.stubGlobal("window", { ogb: {} });
      expect(serverSetupHere(true), "a desktop app without the setup").toBe(false);
      vi.stubGlobal("window", {});
      expect(serverSetupHere(true)).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("the notice of the bots together, as What's new's last slide: for whom", () => {
  it("where its corner notice would show, while main calls it due and it was never drawn", () => {
    expect(togetherSlideDue({ here: true, due: true, drawn: false, kept: false })).toBe(true);
    expect(togetherSlideDue({ here: true, due: true, drawn: true, kept: false }), "drawn in the corner before: the corner keeps it").toBe(false);
    expect(togetherSlideDue({ here: true, due: false, drawn: false, kept: false }), "closed, or no My Cloud to bring together").toBe(false);
  });

  it("not eligible: another place's page, a branded build or a browser never gets the slide; while main has not answered it waits; once shown it stays", () => {
    expect(togetherSlideDue({ here: false, due: true, drawn: false, kept: false })).toBe(false);
    expect(togetherSlideDue({ here: true, due: null, drawn: false, kept: false })).toBeNull();
    expect(togetherSlideDue({ here: true, due: false, drawn: true, kept: true }), "kept in the carousel that showed it").toBe(true);
  });
});
