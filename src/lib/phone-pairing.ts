import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import { teamPlan } from "../../electron/cloud-team-plan.mjs";
import { cloudPlanView } from "./cloud-plan";
import { CUSTOMERS_LINK } from "./connect-link";
import type { Action } from "@/state/store";
import { scrollWithin } from "./scroll-within";

export const phonePairingSettingsAction = (): Extract<Action, { type: "toggleAppSettings" }> => ({
  type: "toggleAppSettings",
  open: true,
  section: "phone",
  phonePairing: true,
});

export type CloudPhoneDestination = "ready" | "not-ready" | null;

export function cloudPhoneDestination(account: CloudAccountState | null | undefined): CloudPhoneDestination {
  if (cloudPlanView(account).kind !== "paid" || teamPlan(account)) return null;
  return account?.status === "connected" && account.machine?.status === "ready" ? "ready" : "not-ready";
}

const PHONE_PAIRING_ACTION = "data-phone-pairing-action";

interface PairingRoot {
  /** the Settings pane holding it, scrolled on its own so the sheet never moves */
  closest?: (selector: string) => Element | null;
  querySelector: (selector: string) => { focus: (options?: FocusOptions) => void } | null;
  focus: (options?: FocusOptions) => void;
}

/** Deferred a frame: Settings settles its own scroll position after its sections' effects run. */
export function revealPhonePairing(
  root: PairingRoot | null,
  schedule: (callback: () => void) => unknown = (callback) => window.requestAnimationFrame(callback),
): boolean {
  if (!root) return false;
  schedule(() => {
    const pane = root.closest?.("[data-settings-scroll]") as HTMLElement | null | undefined;
    if (pane) scrollWithin(pane, root as unknown as HTMLElement, "start", (pane.querySelector<HTMLElement>("[data-settings-header]")?.offsetHeight ?? 96) + 8);
    (root.querySelector(`[${PHONE_PAIRING_ACTION}]:not([disabled])`) ?? root).focus({ preventScroll: true });
  });
  return true;
}

let pairOnOpen = false;

/** `?desktop-settings=phone` opens Settings on the phone pairing. Only with `pair=open`, and only in the desktop app's
 * own window (never a browser tab), does it also open Pair a phone once, so a link can't show a code on someone's screen
 * unasked. */
export function takePhonePairingRequest(href: string, desktop = typeof window !== "undefined" && Boolean(window.ogb)): string | null {
  const url = new URL(href);
  if (url.searchParams.get("desktop-settings") !== "phone") return null;
  pairOnOpen = desktop && url.searchParams.get("pair") === "open";
  url.searchParams.delete("desktop-settings");
  url.searchParams.delete("pair");
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The menu's Connect your phone: the person asked, so the next phone page opens Pair a phone straight away. */
export function phonePairNowAction(): ReturnType<typeof phonePairingSettingsAction> {
  pairOnOpen = true;
  return phonePairingSettingsAction();
}

/** True once, after a `pair=open` link: the phone page opens Pair a phone as it loads. */
export function takePairOnOpen(): boolean {
  const asked = pairOnOpen;
  pairOnOpen = false;
  return asked;
}

/** Where a page signed in by the app goes next: the phone pairing, the SDK customers, back to a path of this same server, or
 * a linked thread. */
export function pairedDestination(search: string): string {
  const params = new URLSearchParams(search);
  if (params.get("desktop-settings") === "phone") return params.get("pair") === "open" ? "/?desktop-settings=phone&pair=open" : "/?desktop-settings=phone";
  if (params.get("connect") === "customers") return CUSTOMERS_LINK;
  const next = params.get("next");
  if (next && /^\/(?!\/)/.test(next) && !next.startsWith("/pair") && !/[\\\s]/.test(next)) return next;
  const thread = params.get("thread");
  if (thread === null) return "/";
  const keep = new URLSearchParams({ thread });
  const bot = params.get("bot");
  if (bot !== null) keep.set("bot", bot);
  return `/?${keep}`;
}
