// @vitest-environment happy-dom
// The real controller and view run against a fake preload bridge.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { CompanionAccountState } from "../types/ogb";
import { PhoneSetupFlowView, usePhoneSetupController, type CompanionState } from "./PhoneSetupFlow";

function PhoneSetupFlow() {
  return createElement(PhoneSetupFlowView, { controller: usePhoneSetupController("ada@example.com") });
}

const account: CompanionAccountState = { available: true, status: "signed-out" };
const companion: CompanionState = { enabled: false, keepAwake: false, port: 8810, devices: [], pairing: null };
const LIMITED = "Too many attempts were made. Wait 12 minutes, then try again.";
const rejected = (message: string) => new Error(`Error invoking remote method 'companion-account:request-code': Error: ${message}`);

let host: HTMLDivElement;
let root: Root;
let requestCode: ReturnType<typeof vi.fn<(email: string) => Promise<CompanionAccountState>>>;
const text = () => host.textContent ?? "";
const button = (label: string | RegExp) =>
  [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim().match(label)) ?? null;
const codeField = () => host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]');
const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync(() => {});
};
const click = async (label: string | RegExp) => {
  flushSync(() => button(label)!.click());
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers();
  setLocale("en");
  requestCode = vi.fn(async () => account);
  (globalThis as { ogb?: unknown }).ogb = {
    companion: { state: async () => companion },
    companionAccount: { state: async () => account, requestCode },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(PhoneSetupFlow)));
  await settle();
  await click(/^Pair/);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (globalThis as { ogb?: unknown }).ogb;
  vi.useRealTimers();
});

describe("asking for another sign-in code", () => {
  it("waits a minute, then sends one to the same address and waits again", async () => {
    await click("Email me a code");
    expect(button(/^Resend code in 1:00$/)?.disabled).toBe(true);
    await settle(59_000);
    expect(button(/^Resend code in/)?.disabled).toBe(true);
    await settle(2_000);
    await click(/Resend code$/);
    expect(requestCode.mock.calls).toEqual([["ada@example.com"], ["ada@example.com"]]);
    expect(button(/^Resend code in/)?.disabled).toBe(true);
  });

  it("stays on the code step with the wait when the resend is refused", async () => {
    await click("Email me a code");
    await settle(61_000);
    requestCode.mockRejectedValueOnce(rejected(LIMITED));
    await click(/Resend code$/);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(LIMITED);
    expect(codeField()).not.toBeNull();
  });

  it("never shows the code step when the email did not go out", async () => {
    requestCode.mockRejectedValueOnce(rejected("We could not send the code. Try again."));
    await click("Email me a code");
    expect(text()).toContain("We could not send the code. Try again.");
    expect(codeField()).toBeNull();
    expect(button("Email me a code")?.disabled).toBe(false);
  });
});
