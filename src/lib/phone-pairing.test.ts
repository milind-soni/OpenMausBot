import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import {
  cloudPhoneDestination,
  pairedDestination,
  phonePairingSettingsAction,
  revealPhonePairing,
  takePhonePairingRequest,
  takePairOnOpen,
  phonePairNowAction,
} from "./phone-pairing";

beforeEach(() => setLocale("en"));
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("opening Settings on the phone pairing", () => {
  it("is the old phone section, which lands on Devices' phones, asking for the pairing to be revealed", () => {
    expect(phonePairingSettingsAction()).toEqual({ type: "toggleAppSettings", open: true, section: "phone", phonePairing: true });
  });

  type Focusable = { focus: (options?: FocusOptions) => void };
  const focusable = () => ({ focus: vi.fn<(options?: FocusOptions) => void>() });
  const pane = { scrollTop: 0, clientHeight: 600, getBoundingClientRect: () => ({ top: 100 }), querySelector: () => ({ offsetHeight: 88 }) };
  const element = (action: Focusable | null) => ({
    closest: vi.fn((_selector: string) => pane as unknown as Element),
    getBoundingClientRect: () => ({ top: 500 }),
    focus: vi.fn<(options?: FocusOptions) => void>(),
    querySelector: vi.fn((_selector: string) => action),
  });
  const now = (callback: () => void) => callback();

  it("scrolls only the Settings pane to the card, never the sheet, and focuses the button that shows the code", () => {
    const action = focusable();
    const root = element(action);
    pane.scrollTop = 0;
    expect(revealPhonePairing(root, now)).toBe(true);
    expect(root.closest).toHaveBeenCalledWith("[data-settings-scroll]");
    expect(pane.scrollTop).toBe(304);
    expect(root.querySelector).toHaveBeenCalledWith("[data-phone-pairing-action]:not([disabled])");
    expect(action.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(root.focus).not.toHaveBeenCalled();
  });

  it("focuses the card itself when there is no button to press yet", () => {
    const root = element(null);
    revealPhonePairing(root, now);
    expect(root.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("waits a frame, and reports a card that is not drawn yet", () => {
    const root = element(focusable());
    const frames: Array<() => void> = [];
    revealPhonePairing(root, (callback) => frames.push(callback));
    expect(root.closest).not.toHaveBeenCalled();
    frames[0]!();
    expect(root.closest).toHaveBeenCalled();
    expect(revealPhonePairing(null, now)).toBe(false);
  });
});

describe("the ?desktop-settings=phone request", () => {
  it("is taken off the address, keeping everything else", () => {
    expect(takePhonePairingRequest("https://home.fly.dev/?desktop-settings=phone")).toBe("/");
    expect(takePhonePairingRequest("https://home.fly.dev/?a=1&desktop-settings=phone#x")).toBe("/?a=1#x");
    expect(takePhonePairingRequest("https://home.fly.dev/?desktop-settings=workspaces")).toBeNull();
    expect(takePhonePairingRequest("https://home.fly.dev/")).toBeNull();
  });

  it("asks once for Pair a phone with pair=open, in the desktop window only, and drops the flag from the address", () => {
    expect(takePhonePairingRequest("https://home.fly.dev/?desktop-settings=phone&pair=open", false)).toBe("/");
    expect(takePairOnOpen()).toBe(false);
    expect(takePhonePairingRequest("https://home.fly.dev/?desktop-settings=phone&pair=open", true)).toBe("/");
    expect(takePairOnOpen()).toBe(true);
    expect(takePairOnOpen()).toBe(false);
  });

  it("opens Pair a phone once from the menu's Connect your phone", () => {
    expect(phonePairNowAction()).toEqual({ type: "toggleAppSettings", open: true, section: "phone", phonePairing: true });
    expect(takePairOnOpen()).toBe(true);
    expect(takePairOnOpen()).toBe(false);
  });

  it("survives pairing, and nothing else does", () => {
    expect(pairedDestination("?desktop-settings=phone&pair=open")).toBe("/?desktop-settings=phone&pair=open");
    expect(pairedDestination("?desktop-settings=phone")).toBe("/?desktop-settings=phone");
    expect(pairedDestination("?desktop-settings=phone&next=https://evil.example")).toBe("/?desktop-settings=phone");
    expect(pairedDestination("?desktop-settings=workspaces")).toBe("/");
    expect(pairedDestination("?connect=customers")).toBe("/?connect=customers");
    expect(pairedDestination("?connect=keys")).toBe("/");
    expect(pairedDestination("?next=//evil.example")).toBe("/");
    expect(pairedDestination("")).toBe("/");
  });

  it("keeps a linked thread through sign-in, and nothing else with it", () => {
    expect(pairedDestination("?thread=t-1&bot=scout")).toBe("/?thread=t-1&bot=scout");
    expect(pairedDestination("?thread=t%201&x=1")).toBe("/?thread=t+1");
    expect(pairedDestination("?bot=scout")).toBe("/");
    expect(pairedDestination("?thread=t-1&next=/settings")).toBe("/settings");
  });
});

describe("the person's Cloud as a destination on this computer", () => {
  const origin = "https://home-7f3k2.fly.dev";
  const paid = (patch: Partial<CloudAccountState> = {}): CloudAccountState => ({
    status: "connected", entitlement: { plan: "pro", tier: "personal", status: "active", expiresAt: null, version: 1 }, machine: { status: "ready", origin }, ...patch,
  });

  it("a paid plan, any tier, with the Cloud Ready, is offered", () => {
    for (const tier of [undefined, "personal", "pro", "max", "team"]) {
      expect(cloudPhoneDestination(paid({ entitlement: { plan: "pro", ...(tier ? { tier } : {}), status: "active", expiresAt: null, version: 1 } }))).toBe("ready");
    }
    expect(cloudPhoneDestination(paid({ checking: true }))).toBe("ready");
  });

  it("a paid plan whose Cloud is not Ready is a hint only", () => {
    for (const machine of [{ status: "provisioning" }, { status: "stopped", origin }, { status: "payment-problem", origin }, { status: "failed", origin }] as const) {
      expect(cloudPhoneDestination(paid({ machine }))).toBe("not-ready");
    }
    expect(cloudPhoneDestination(paid({ machine: undefined }))).toBe("not-ready");
  });

  it("a Team or Business plan has no Cloud of its own to pair here: nothing, never 'once it's ready'", () => {
    const acme = [{ id: "team-acme", name: "Acme", role: "owner" as const, machine: { status: "ready" as const, origin: "https://omb-t-2.fly.dev" } }];
    for (const tier of ["team", "business"]) {
      expect(cloudPhoneDestination(paid({ entitlement: { plan: "pro", tier, status: "active", expiresAt: null, version: 1 }, machine: undefined, teams: acme })), tier).toBeNull();
    }
  });

  it("no paid plan, signed out or not known yet: nothing", () => {
    expect(cloudPhoneDestination(null)).toBeNull();
    expect(cloudPhoneDestination({ status: "signed-out" })).toBeNull();
    expect(cloudPhoneDestination({ status: "signed-out", message: "restoring" })).toBeNull();
    expect(cloudPhoneDestination(paid({ entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } }))).toBeNull();
    expect(cloudPhoneDestination(paid({ entitlement: { plan: "pro", status: "inactive", expiresAt: null, version: 1 } }))).toBeNull();
    expect(cloudPhoneDestination({ status: "unavailable", lastPlan: { tier: "pro", active: true }, machine: { status: "ready", origin } })).toBeNull();
    expect(cloudPhoneDestination({ status: "reauth-required", lastPlan: { tier: "pro", active: true } })).toBeNull();
  });

});
