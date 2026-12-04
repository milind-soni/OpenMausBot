// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { accountLine, useAccountSummary, type AccountSummary } from "./account-summary";

beforeEach(() => setLocale("en"));
afterEach(() => vi.unstubAllGlobals());

const line = (summary: Partial<AccountSummary>) =>
  accountLine({ signedIn: null, email: null, plan: null, paid: false, ...summary }, { browser: false, place: "croissant.home.arpa", openSource: false });

it("never says Signed in for an account this page could not read", () => {
  expect(line({})).toBe("MausBot account");
  expect(line({ signedIn: true, email: "ada@example.com" })).toBe("ada@example.com");
  expect(line({ signedIn: false })).toBe("Not signed in");
});

it("reads who is signed in from main on a server's page of the person's own, where the plan is not answered", async () => {
  vi.stubGlobal("ogb", {
    accountSheet: { offered: async () => true, open: async () => {}, who: async () => ({ signedIn: true, email: "ada@example.com" }) },
    cloudPlan: { state: async () => { throw new Error("cloud-plan:state is only available in this app's window"); } },
  });
  const seen: AccountSummary[] = [];
  function Probe() { seen.push(useAccountSummary()); return null; }
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(createElement(Probe)));
  await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ signedIn: true, email: "ada@example.com" }));
  flushSync(() => root.unmount());
});
