// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPlanBridge, CloudPlanSnapshot } from "../../electron/cloud-account.mjs";
import type { CloudOfferPlan, CloudPlanAllowances, CloudUsage } from "../../electron/cloud-home.mjs";
import { forgetAnnouncementCards } from "@/lib/announcements";
import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";

const store = vi.hoisted(() => ({ config: {} as Record<string, any>, bots: [] as Array<{ id: string; busy?: boolean }>, prompts: null as unknown, saved: [] as string[][], dispatch: null as any, track: null as any,
  screen: {} as Record<string, unknown>, refuse: false }));
vi.mock("@/lib/analytics", () => ({ track: (...args: unknown[]) => store.track(...args) }));
vi.mock("@/state/store", async original => ({ ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: store.bots, config: store.config, liveCall: null, welcomeOpen: false, tourOpen: false, ...store.screen }, dispatch: store.dispatch }),
  api: async (path: string, init?: RequestInit) => {
    if (path === "/api/announcements") return { cards: [], ...(store.prompts ? { prompts: store.prompts } : {}) };
    if (store.refuse) throw new Error("the record is full");
    const hints = JSON.parse(String(init?.body)).onboarding.hintsSeen as string[];
    store.saved.push(hints); store.config = { ...store.config, onboarding: { ...store.config.onboarding, hintsSeen: hints } };
    return store.config;
  } }));
import { forgetUpgradeCards, UpgradeCardSlot } from "./UpgradeCard";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import type { WelcomeViewer } from "@/lib/onboarding";

// The card over the message box of the person's own Cloud, rendered as the chat renders it, against a bridge that answers as main does.
const DAY = 86_400_000;
const sizes = (extra: Partial<CloudPlanAllowances>): CloudPlanAllowances => ({ cpus: 1, memoryMb: 2048, diskGb: 10, maxDiskGb: 10, computers: 1, computerHours: 10, voiceCharacters: 1, ...extra });
const PLANS: CloudOfferPlan[] = [{ tier: "starter", amount: 1500, allowances: sizes({}) }, { tier: "pro", amount: 4900, allowances: sizes({ cpus: 2, memoryMb: 4096, maxDiskGb: 100, computerHours: 50 }) }];
const usage: CloudUsage = { tier: "starter", resetsAt: Date.UTC(2027, 0, 1), meters: [{ kind: "storage", used: 2, max: 10 }], upgrades: [{ tier: "pro", amount: 4900 }, { tier: "max", amount: 9900 }] };
const PREVIEW = { plan: "pro", from: "starter", trial: false, price: 4900, chargeNow: 3120, tax: 0, nextBillingAt: Date.UTC(2027, 0, 18), expiresAt: Date.now() + 600_000 };
const stopped = (): Message[] => [
  { id: "m1", role: "user", kind: "text", text: "Compare these", at: Date.now() - 5_000 },
  { id: "e1", role: "bot", kind: "activity", at: Date.now() - 1_000, tool: { name: "error: Ran out of room, so I stopped this task to keep everything else running.", ok: false, nameCode: "chat.notice.memoryReclaimedTask" } },
] as Message[];
let container: HTMLDivElement, root: Root, snapshot: CloudPlanSnapshot;
function bridge(overrides: Partial<CloudPlanBridge> = {}): CloudPlanBridge & Record<"upgradePreview" | "upgrade" | "manage" | "plans", ReturnType<typeof vi.fn>> {
  return { state: vi.fn(async () => snapshot), manage: vi.fn(async () => {}), plans: vi.fn(async () => PLANS),
    upgradePreview: vi.fn(async () => ({ outcome: "preview" as const, preview: PREVIEW })),
    upgrade: vi.fn(async () => ({ outcome: "upgraded" as const, tier: "pro" })), ...overrides } as never;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en"); forgetAnnouncementCards(); forgetUpgradeCards();
  globalThis.localStorage?.clear();
  store.bots = [{ id: "chief" }]; store.saved = []; store.dispatch = vi.fn(); store.track = vi.fn(); store.screen = {}; store.refuse = false;
  store.prompts = { upgradeCards: true, cloudPopup: true };
  store.config = { cloudHome: true, onboarding: { completedAt: "2026-09-01", version: 1, reelSeen: true, hintsSeen: ["met-chief"] } };
  snapshot = { status: "paid", tier: "starter", usage };
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const show = async (plan: CloudPlanBridge | null, messages: Message[] = stopped()) => {
  vi.stubGlobal("window", Object.assign(window, { ogb: plan ? { cloudPlan: plan } : undefined }));
  await act(async () => { root.render(createElement(UpgradeCardSlot, { bot: { id: "chief", busy: false }, messages })); });
  await settle();
};
const card = () => document.querySelector<HTMLElement>("[data-upgrade-card]");
const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent === label || item.getAttribute("aria-label") === label);
const click = async (target: Element | null | undefined) => { expect(target).toBeTruthy(); await act(async () => { (target as HTMLElement).click(); }); await settle(); };
const SHOWN = /^upc-memory-s\d{13}$/, HIDDEN = /^upc-memory-x\d{13}$/;

describe("the upgrade card in a chat", () => {
  it("says what just happened and what the next plan has, marks itself shown for the day, and its Upgrade goes through the usual preview and confirmation with its own source", async () => {
    const plan = bridge();
    await show(plan);
    expect(card()?.getAttribute("data-upgrade-card")).toBe("memory");
    expect(card()?.textContent).toBe("This Cloud ran out of memory while this task was running.Pro has 4 GB of memory and 2 CPUs, so more bots can work at once. $49 a month. Today you pay only for the rest of this month.This Cloud ran out of memory while this task was running. Pro has 4 GB of memory and 2 CPUs, so more bots can work at once.Upgrade to Pro");
    expect(card()?.closest("[role=dialog]"), "never a dialog: the chat stays usable").toBeNull(); expect(card()?.hasAttribute("data-ask-card")).toBe(false);
    expect(card()!.querySelectorAll("button"), "one Upgrade and a small dismiss").toHaveLength(2);
    expect(store.saved).toEqual([["met-chief", expect.stringMatching(SHOWN)]]);
    expect(card()!.querySelector("[role=status]")?.textContent, "said once, politely, to a screen reader").toBe("This Cloud ran out of memory while this task was running. Pro has 4 GB of memory and 2 CPUs, so more bots can work at once.");
    expect(store.track.mock.calls).toEqual([["upgrade_card", { action: "shown", kind: "memory" }]]);
    expect(card(), "the record now says shown today, and the card on screen stays").not.toBeNull();
    await click(button("Upgrade to Pro"));
    expect(plan.upgradePreview).toHaveBeenCalledExactlyOnceWith("pro", "upgrade_card_memory");
    expect(plan.upgrade).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Today you pay $31.20");
    await click([...document.querySelectorAll("button")].filter(item => item.textContent === "Upgrade to Pro").at(-1));
    expect(plan.upgrade).toHaveBeenCalledExactlyOnceWith("pro", "upgrade_card_memory");
    expect(card()?.getAttribute("data-upgrade-card")).toBe("upgraded");
    expect(card()?.textContent).toBe("You're on Pro now. Your new allowances are ready.Got it");
    await click(button("Got it"));
    expect(card(), "Got it leaves nothing behind, though the session still lists a plan above").toBeNull();
    expect(store.track.mock.calls.map((call: unknown[]) => (call[1] as { action: string }).action)).toEqual(["shown", "clicked"]);
  });

  it("its small ✕ hides that kind for a week, here and in the record", async () => {
    await show(bridge());
    await click(button("Hide for a week"));
    expect(card()).toBeNull();
    expect(store.saved.at(-1)).toEqual(expect.arrayContaining([expect.stringMatching(HIDDEN)]));
    expect(store.track).toHaveBeenLastCalledWith("upgrade_card", { action: "dismissed", kind: "memory" });
    await act(async () => root.unmount()); root = createRoot(container); forgetUpgradeCards();
    await show(bridge());
    expect(card(), "a reload").toBeNull();
  });

  it("shown once already in the last day, on another device: not again", async () => {
    store.config.onboarding.hintsSeen = [`upc-memory-s${Date.now() - 23 * 3_600_000}`];
    await show(bridge());
    expect(card()).toBeNull(); expect(store.saved).toEqual([]); expect(store.track).not.toHaveBeenCalled();
  });

  it("a declined card says so and opens the Plan page from the card", async () => {
    const plan = bridge({ upgrade: vi.fn(async () => ({ outcome: "refused" as const, code: "payment_failed" as const })) });
    await show(plan);
    await click(button("Upgrade to Pro"));
    await click([...document.querySelectorAll("button")].filter(item => item.textContent === "Upgrade to Pro").at(-1));
    expect(card()?.textContent).toContain("Your payment didn't go through, so your plan hasn't changed. Update your card on your Plan page, then try again.");
    await click(card()!.querySelector("[data-upgrade-fix]"));
    expect(plan.manage).toHaveBeenCalledOnce();
  });

  it("renders nothing with the server's switch off, promotional messages off, or a server that says nothing of it", async () => {
    for (const off of [() => { store.prompts = { upgradeCards: false, cloudPopup: true }; }, () => { store.prompts = null; }, () => { store.config.features = { promotions: false }; }]) {
      forgetAnnouncementCards(); store.prompts = { upgradeCards: true, cloudPopup: true }; store.config = { ...store.config, features: {} };
      off();
      const plan = bridge();
      await show(plan);
      expect(container.innerHTML).toBe("");
      expect(plan.plans, "nothing is even asked").not.toHaveBeenCalled(); expect(store.saved).toEqual([]);
      await act(async () => root.unmount()); root = createRoot(container);
    }
  });

  it("renders nothing for anyone but the person who pays, on their own Cloud's page in the desktop app", async () => {
    const cases: Array<[string, () => CloudPlanBridge | null]> = [
      ["a browser tab or a phone: no bridge", () => null],
      ["this computer's own chats", () => { store.config.cloudHome = false; return bridge(); }],
      ["a self-hosted or company server", () => { store.config.cloudHome = false; store.config.edition = { edition: "enterprise", features: [] }; return bridge(); }],
      ["a team's Cloud, its members and its owner alike", () => { store.config.team = { id: "t", name: "Team" }; return bridge(); }],
      ["a Cloud someone else pays for: main answers no plan", () => { snapshot = { status: "none" }; return bridge(); }],
      ["a guest: main refuses the page", () => bridge({ state: vi.fn(async () => { throw new Error("not your Cloud"); }) })],
      ["the top plan", () => { snapshot = { status: "paid", tier: "max", usage: { ...usage, tier: "max", upgrades: [] } }; return bridge(); }],
      ["an Admin that changes no plans from the app", () => { snapshot = { status: "paid", tier: "starter", usage: { ...usage, upgrades: [] } }; return bridge(); }],
    ];
    for (const [name, arrange] of cases) {
      store.config = { cloudHome: true, onboarding: { completedAt: "2026-09-01", version: 1, reelSeen: true, hintsSeen: [] } }; snapshot = { status: "paid", tier: "starter", usage };
      await show(arrange());
      expect(container.innerHTML, name).toBe(""); expect(store.saved, name).toEqual([]);
      await act(async () => root.unmount()); root = createRoot(container);
    }
  });

  it("in a browser: what happened, and one way to the Plan page, for the Cloud's owner only", async () => {
    const opened = vi.fn(() => ({}) as Window);
    vi.stubGlobal("open", opened); Object.assign(window, { open: opened });
    const inBrowser = async (viewer: Partial<WelcomeViewer> | null, config: Record<string, unknown> = {}) => {
      await act(async () => root.unmount()); root = createRoot(container); forgetUpgradeCards(); globalThis.localStorage?.clear();
      store.config = { cloudHome: true, cloudPlan: "pro", cloudTrial: false, onboarding: { completedAt: "2026-09-01", version: 1, reelSeen: true, hintsSeen: [] }, ...config };
      Object.assign(window, { ogb: undefined });
      await act(async () => { root.render(createElement(PageViewerContext.Provider, { value: viewer && { hosted: true, canSave: false, cloudHome: true, ...viewer }, children: createElement(UpgradeCardSlot, { bot: { id: "chief", busy: false }, messages: stopped() }) })); });
      await settle();
    };
    await inBrowser({ canSave: true });
    expect(card()?.textContent).toContain("This Cloud ran out of memory while this task was running.Consider upgrading your plan: a bigger one has more.");
    await click(button("Upgrade"));
    expect(String((opened.mock.calls as unknown[][])[0]?.[0])).toBe("https://cloud.openmausbot.com/cloud?upgrade=1");
    expect(store.track.mock.calls.map((call: unknown[]) => call[1])).toEqual([{ action: "shown", kind: "memory" }, { action: "clicked", kind: "memory" }]);
    for (const [name, viewer, config] of [["a guest", {}, {}], ["nobody known yet", null, {}], ["the top plan", { canSave: true }, { cloudPlan: "max" }], ["an older server", { canSave: true }, { cloudPlan: undefined }],
      ["a free trial", { canSave: true }, { cloudTrial: true }], ["an Admin that never said whether a trial runs", { canSave: true }, { cloudTrial: undefined }],
      ["a team's Cloud", { canSave: true }, { team: { id: "t", name: "Team" } }]] as Array<[string, Partial<WelcomeViewer> | null, Record<string, unknown>]>) {
      await inBrowser(viewer, config);
      expect(card(), name).toBeNull();
    }
  });

  it("Claude credit used up: names the next plan's credit, and a full disk is said in the chat though the sidebar says it too", async () => {
    const plan = bridge({ plans: vi.fn(async () => [PLANS[0]!, { ...PLANS[1]!, allowances: { ...PLANS[1]!.allowances!, claudeCreditUsdPerMonth: 49 } }]) });
    await show(plan, [stopped()[0]!, { id: "e1", role: "bot", kind: "activity", at: Date.now() - 1_000, tool: { name: "error: words", ok: false, setup: true, trialCredit: "used_up" } } as Message]);
    expect(card()?.dataset.upgradeCard).toBe("credit");
    expect(card()?.textContent).toContain("Your included Claude credit is used up.Pro includes $49 of Claude credit every month.");
    await click(button("Upgrade to Pro"));
    expect(plan.upgradePreview).toHaveBeenCalledExactlyOnceWith("pro", "app_usage");
    await act(async () => root.unmount()); root = createRoot(container);
    document.body.insertAdjacentHTML("beforeend", '<div data-cloud-usage-card=""><i data-meter="storage"></i></div>');
    for (const [used, shown] of [[9.5, false], [10, true]] as const) {
      snapshot = { status: "paid", tier: "starter", usage: { ...usage, meters: [{ kind: "storage", used, max: 10 }] } };
      await show(bridge(), []);
      expect(Boolean(card()), `${used} of 10 GB`).toBe(shown);
      await act(async () => root.unmount()); root = createRoot(container);
    }
  });

  it("voice running out says so though this month's disk card was already shown", async () => {
    snapshot = { status: "paid", tier: "starter", usage: { ...usage, meters: [{ kind: "storage", used: 9.5, max: 10 }, { kind: "voice", used: 0.95, max: 1 }] } };
    store.config.onboarding.hintsSeen = [`upc-disk-s${Date.now() - 2 * DAY}`];
    await show(bridge({ plans: vi.fn(async () => [PLANS[0]!, { ...PLANS[1]!, allowances: { ...PLANS[1]!.allowances!, voiceCharacters: 60_000 } }]) }), []);
    expect(card()?.dataset.upgradeCard).toBe("voice");
    expect(card()?.textContent).toContain("You've used 95% of this month's voice replies.");
    expect(card()?.textContent).toContain("Pro includes about 60 minutes of voice replies a month.");
  });

  it("an open confirmation survives the chat scrolling away from its latest message, and the card comes back with it", async () => {
    const plan = bridge();
    await show(plan);
    await click(button("Upgrade to Pro"));
    await act(async () => { root.render(createElement(UpgradeCardSlot, { bot: { id: "chief", busy: false }, messages: stopped(), show: false })); });
    expect(card()).toBeNull();
    expect(document.body.textContent, "the confirmation is still there").toContain("Today you pay $31.20");
    await click([...document.querySelectorAll("button")].find(item => item.textContent === "Upgrade to Pro"));
    expect(plan.upgrade).toHaveBeenCalledExactlyOnceWith("pro", "upgrade_card_memory");
  });

  it("stands down while the sidebar's room card says the same thing", async () => {
    snapshot = { status: "paid", tier: "starter", usage, room: { id: "offer-1", cause: { kind: "memory", waits: 3, waitMinutes: 6, stopped: 1 },
      plan: { tier: "pro", amount: 4900, memoryMb: 4096, fromMemoryMb: 2048, diskGb: 100, fromDiskGb: 10 } } };
    await show(bridge());
    expect(card()).toBeNull();
  });

  it("a nearly full disk shows in a chat with nothing else to say, once, unless the sidebar is showing storage now or the person hid it there this period", async () => {
    const full = { ...usage, meters: [{ kind: "storage" as const, used: 9.5, max: 10 }] };
    snapshot = { status: "paid", tier: "starter", usage: full };
    const sidebar = document.createElement("aside"); document.body.append(sidebar);
    sidebar.innerHTML = '<section data-cloud-usage-card="near"><div data-meter="storage"></div></section>';
    await show(bridge(), []);
    expect(card(), "the sidebar's usage card is on screen with the storage meter").toBeNull();
    await act(async () => root.unmount()); root = createRoot(container);
    sidebar.innerHTML = '<section data-cloud-room-card="upgrade" data-room-cause="disk"></section>';
    await show(bridge(), []);
    expect(card(), "the sidebar's room card is about the disk").toBeNull();
    await act(async () => root.unmount()); root = createRoot(container);
    sidebar.innerHTML = '<section data-cloud-usage-card="near"><div data-meter="computerHours"></div></section>';
    localStorage.setItem("openmausbot.usageCard.dismissed.v1", `${usage.resetsAt}:near`);
    await show(bridge(), []);
    expect(card(), "the person hid the usage card for this period: the chat doesn't say it instead").toBeNull();
    await act(async () => root.unmount()); root = createRoot(container); localStorage.clear();
    // The sidebar folded away (the icon rail, a phone's width) or showing other meters: storage is said nowhere.
    const plan = bridge();
    vi.stubGlobal("window", Object.assign(window, { ogb: { cloudPlan: plan } }));
    const slot = (key: string) => createElement(UpgradeCardSlot, { key, bot: { id: key, busy: false }, messages: [] });
    await act(async () => { root.render(createElement("div", null, slot("chief"), slot("research"))); });
    await settle();
    expect(document.querySelectorAll("[data-upgrade-card]"), "two chats side by side: one card").toHaveLength(1);
    expect(card()?.getAttribute("data-upgrade-card")).toBe("disk");
    expect(card()?.textContent).toContain("This Cloud's storage is 95% full: 9.5 GB of 10 GB.Pro grows to 100 GB of storage.");
    expect(store.saved.filter(hints => hints.some(hint => hint.startsWith("upc-disk-s"))), "marked once").toHaveLength(1);
    await act(async () => root.unmount()); root = createRoot(container); forgetUpgradeCards();
    await show(bridge(), []);
    expect(card(), "a reload later in the same billing period: not again").toBeNull();
  });

  it("a hide dated a year ahead by a clock that was wrong is saved as made now, in the record and in this page's storage", async () => {
    const ahead = Date.now() + 365 * DAY;
    store.config.onboarding.hintsSeen = ["met-chief", `upc-memory-x${ahead}`];
    localStorage.setItem("openmausbot.upgradeCards.v1", JSON.stringify([`upc-memory-x${ahead}`]));
    await show(bridge());
    expect(card(), "hidden as of now").toBeNull();
    expect(store.saved).toHaveLength(1);
    const [kept, mark] = store.saved[0]!;
    expect(kept).toBe("met-chief"); expect(mark).toMatch(HIDDEN);
    expect(Number(mark!.slice("upc-memory-x".length))).toBeLessThanOrEqual(Date.now());
    expect(Number(JSON.parse(localStorage.getItem("openmausbot.upgradeCards.v1")!)[0].slice("upc-memory-x".length))).toBeLessThanOrEqual(Date.now());
  });

  it("a paying account whose record keeps an old trial end still sees the card", async () => {
    snapshot = { status: "paid", tier: "starter", usage: { ...usage, trialEndsAt: Date.now() - 90 * DAY } };
    await show(bridge());
    expect(card()?.getAttribute("data-upgrade-card")).toBe("memory");
  });

  it("an app from before the catalog shows nothing: its main would refuse this card's upgrade", async () => {
    snapshot = { status: "paid", tier: "starter", usage, room: { id: "offer-1", cause: { kind: "disk", usedGb: 9, capGb: 10 },
      plan: { tier: "pro", amount: 4900, memoryMb: 4096, fromMemoryMb: 2048, diskGb: 100, fromDiskGb: 10 } } };
    localStorage.setItem("openmausbot.roomCard.hidden.v1", "offer-1");
    const old = bridge(); delete (old as { plans?: unknown }).plans;
    await show(old);
    expect(container.innerHTML, "though the room offer has the numbers").toBe(""); expect(store.saved).toEqual([]);
    await act(async () => root.unmount()); root = createRoot(container);
    await show(bridge({ plans: vi.fn(async () => []) }));
    expect(card()?.textContent, "this app, the catalog unreadable: the room offer's memory stands in").toContain("Pro has 4 GB of memory, so more bots can work at once.");
  });

  it("nothing while the catalog loads, on a desktop an organization runs, or in a free trial", async () => {
    let answer: (plans: CloudOfferPlan[]) => void = () => {};
    await show(bridge({ plans: vi.fn(() => new Promise<CloudOfferPlan[]>((resolve) => { answer = resolve; })) }));
    expect(container.innerHTML, "no card, and no numbers that change under the reader").toBe("");
    await act(async () => { answer(PLANS); }); await settle();
    expect(card()?.textContent).toContain("Pro has 4 GB of memory and 2 CPUs");
    for (const arrange of [
      () => bridge({ plans: vi.fn(async () => null) }),
      () => { snapshot = { status: "paid", tier: "starter", usage: { ...usage, trialEndsAt: Date.now() + 5 * DAY } }; return bridge(); },
      () => { snapshot = { status: "paid", tier: "starter", usage, trial: { state: "active", endsAt: Date.now() + 5 * DAY, amount: 1500, chargeAt: null, holdUntil: null, deleteAt: null, keep: "none" } }; return bridge(); },
    ]) {
      await act(async () => root.unmount()); root = createRoot(container); forgetUpgradeCards(); snapshot = { status: "paid", tier: "starter", usage };
      localStorage.clear(); store.saved = []; store.config.onboarding.hintsSeen = [];
      await show(arrange());
      expect(container.innerHTML).toBe(""); expect(store.saved).toEqual([]);
    }
  });

  it("nothing over a live call, the welcome or the tour", async () => {
    for (const screen of [{ liveCall: { status: "live" } }, { welcomeOpen: true }, { tourOpen: true }]) {
      store.screen = screen;
      await show(bridge());
      expect(container.innerHTML, JSON.stringify(screen)).toBe("");
      await act(async () => root.unmount()); root = createRoot(container);
    }
    store.screen = { liveCall: { status: "ended" } };
    await show(bridge());
    expect(card()).not.toBeNull();
  });

  it("a save the server refuses still rests the card on this page, shown and hidden alike", async () => {
    store.refuse = true;
    await show(bridge());
    expect(card()).not.toBeNull(); expect(store.saved).toEqual([]);
    await act(async () => root.unmount()); root = createRoot(container); forgetUpgradeCards();
    await show(bridge());
    expect(card(), "a reload within the day: this page's own storage holds it").toBeNull();
  });
});
