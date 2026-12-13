// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPlanBridge } from "../../electron/cloud-account.mjs";
import type { CloudUsage } from "../../electron/cloud-home.mjs";
import type { UpgradePopupView } from "@/lib/cloud-popup";
import { setLocale } from "@/lib/i18n";

vi.mock("./Avatar", async original => ({ ...await original<typeof import("./Avatar")>(), MausAvatar: () => null }));
import { CloudOfferPopup } from "./CloudOfferPopup";
import { CloudUpgradePopup } from "./CloudUpgradePopup";
import { otherDialogOpen } from "./notice-dialogs";

// The upgrade form of the Cloud popup, as the notice queue renders it, against a bridge that answers as main does.
const usage: CloudUsage = { tier: "starter", resetsAt: Date.UTC(2027, 0, 1), meters: [], upgrades: [{ tier: "pro", amount: 4900 }] };
const VIEW: UpgradePopupView = { tier: "pro", title: "Give your bots more room with Pro", points: ["4 GB of memory and 2 CPUs, so more bots can work at once", "50 cloud desktop hours a month"],
  price: "$49 a month. Today you pay only for the rest of this month.", action: "Upgrade to Pro" };
const PREVIEW = { plan: "pro", from: "starter", trial: false, price: 4900, chargeNow: 3120, tax: 0, nextBillingAt: Date.UTC(2027, 0, 18), expiresAt: Date.now() + 600_000 };
let container: HTMLDivElement, root: Root;
const calls = { clicked: vi.fn(), dismiss: vi.fn(), never: vi.fn() };
function bridge(overrides: Partial<CloudPlanBridge> = {}): CloudPlanBridge & Record<"upgradePreview" | "upgrade" | "manage", ReturnType<typeof vi.fn>> {
  return { state: vi.fn(), manage: vi.fn(async () => {}), upgradePreview: vi.fn(async () => ({ outcome: "preview" as const, preview: PREVIEW })),
    upgrade: vi.fn(async () => ({ outcome: "upgraded" as const, tier: "pro" })), ...overrides } as never;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); setLocale("en");
  for (const call of Object.values(calls)) call.mockClear();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const show = async (plan: CloudPlanBridge) => {
  await act(async () => { root.render(createElement(CloudUpgradePopup, { view: VIEW, usage, bridge: plan, onClicked: calls.clicked, onDismiss: calls.dismiss, onNever: calls.never })); });
  await settle();
};
const popup = () => document.querySelector<HTMLElement>("[data-cloud-offer-popup]");
const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent === label || item.getAttribute("aria-label") === label);
const click = async (target: Element | null | undefined) => { expect(target).toBeTruthy(); await act(async () => { (target as HTMLElement).click(); }); await settle(); };

describe("the Cloud popup's upgrade form", () => {
  it("is one dialog of the queue's own: a title, what the next plan raises, its price, one Upgrade, Not now, Don't show again and a close", async () => {
    await show(bridge());
    expect(popup()?.getAttribute("role")).toBe("dialog"); expect(popup()?.getAttribute("aria-modal")).toBe("true");
    expect(popup()?.textContent).toBe("Give your bots more room with Pro4 GB of memory and 2 CPUs, so more bots can work at once50 cloud desktop hours a month$49 a month. Today you pay only for the rest of this month.Upgrade to ProNot nowDon't show again");
    expect([...popup()!.querySelectorAll("button")].map(item => item.textContent || item.getAttribute("aria-label"))).toEqual(["Upgrade to Pro", "Not now", "Don't show again", "Close"]);
    expect(otherDialogOpen(true, true), "the queue never counts its own popup as another dialog").toBe(false);
    expect(document.activeElement, "focus is on the dialog, never on Upgrade").toBe(popup());
  });

  it("Upgrade is the usual one: the preview, then the person's confirmation, with the popup's own source", async () => {
    const plan = bridge();
    await show(plan);
    await click(button("Upgrade to Pro"));
    expect(calls.clicked).toHaveBeenCalledOnce();
    expect(plan.upgradePreview).toHaveBeenCalledExactlyOnceWith("pro", "upgrade_popup");
    expect(plan.upgrade, "nothing changes before the confirmation").not.toHaveBeenCalled();
    expect(popup(), "the confirmation stands alone").toBeNull();
    expect(document.body.textContent).toContain("Pro is $49 a month and starts right away. Today you pay $31.20");
    await click([...document.querySelectorAll("button")].find(item => item.textContent === "Upgrade to Pro"));
    expect(plan.upgrade).toHaveBeenCalledExactlyOnceWith("pro", "upgrade_popup");
    expect(popup()?.textContent).toBe("Give your bots more room with ProYou're on Pro now. Your new allowances are ready.Got it");
    await click(button("Got it"));
    expect(calls.dismiss).toHaveBeenCalledOnce(); expect(calls.never).not.toHaveBeenCalled();
  });

  it("a declined card says nothing changed and opens the Plan page from the popup", async () => {
    const plan = bridge({ upgrade: vi.fn(async () => ({ outcome: "refused" as const, code: "payment_failed" as const })) });
    await show(plan);
    await click(button("Upgrade to Pro"));
    await click([...document.querySelectorAll("button")].find(item => item.textContent === "Upgrade to Pro"));
    expect(popup()?.textContent).toContain("Your payment didn't go through, so your plan hasn't changed. Update your card on your Plan page, then try again.");
    expect(button("Upgrade to Pro"), "and it can be tried again").toBeTruthy();
    await click(popup()!.querySelector("[data-upgrade-fix]"));
    expect(plan.manage).toHaveBeenCalledOnce();
  });

  it("Not now, the close and Escape only close it; Don't show again says never", async () => {
    await show(bridge());
    await click(button("Not now")); await click(button("Close"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(calls.dismiss).toHaveBeenCalledTimes(3); expect(calls.never).not.toHaveBeenCalled();
    await click(button("Don't show again"));
    expect(calls.never).toHaveBeenCalledOnce();
  });
});

describe("the Cloud popup for someone with no plan", () => {
  it("has Don't show again only where it comes back", async () => {
    const view = { price: "Plans from $15 a month", credit: false };
    await act(async () => { root.render(createElement(CloudOfferPopup, { view, onBuy: calls.clicked, onDismiss: calls.dismiss })); });
    expect([...popup()!.querySelectorAll("button")].map(item => item.textContent || item.getAttribute("aria-label"))).toEqual(["Get MausBot Cloud", "Not now", "Close"]);
    await act(async () => { root.render(createElement(CloudOfferPopup, { view, onBuy: calls.clicked, onDismiss: calls.dismiss, onNever: calls.never })); });
    expect(popup()?.textContent).toBe("Keep your bots working with MausBot CloudYour bots keep running when this computer is off or asleepReach them from your phone, wherever you areNothing to set up: we run it for youPlans from $15 a monthGet MausBot CloudNot nowDon't show again");
    await click(button("Don't show again"));
    expect(calls.never).toHaveBeenCalledOnce(); expect(calls.clicked).not.toHaveBeenCalled();
  });
});
