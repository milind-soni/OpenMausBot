// @vitest-environment happy-dom
// The accounts sheet on the rail's page opens as main asks: from the menu bar's Server list, on another account's
// sign-in or saying why a switch didn't go, as a click on that account's tab does.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountsSheetRequest } from "../../electron/cloud-account.mjs";
import { setLocale } from "@/lib/i18n";
import { useAccountsSheet } from "./AccountMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null, ask: (request: AccountsSheetRequest) => void = () => {};
let seen: ReturnType<typeof useAccountsSheet> | null = null;
const expand = vi.fn(async () => {}), sheetClosed = vi.fn(async () => {});

function Probe() { seen = useAccountsSheet(); return null; }
async function mount(pending: AccountsSheetRequest | false) {
  Object.assign(window, { ogb: { rail: { expand }, accounts: { sheetPending: vi.fn(async () => pending), sheetClosed, onOpenSheet: (callback: typeof ask) => { ask = callback; return () => {}; } } } });
  root = createRoot(host);
  await act(async () => { root!.render(createElement(Probe)); });
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
}

beforeEach(() => { setLocale("en"); vi.clearAllMocks(); host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete (window as { ogb?: unknown }).ogb; });

it("opens on that account's sign-in, then says why a later switch didn't go, each ask afresh; closing gives the window back", async () => {
  await mount(false);
  expect(seen!.open).toBe(false);
  await act(async () => { ask({ adding: "b@example.test" }); });
  expect([seen!.open, seen!.adding, seen!.note]).toEqual([true, "b@example.test", null]);
  expect(expand).toHaveBeenLastCalledWith(true);
  const first = seen!.asked;
  await act(async () => { ask({ outcome: "moving" }); });
  expect([seen!.adding, seen!.note, seen!.asked > first]).toEqual([null, "This computer's bots are moving to the Cloud. You can open this once that's done.", true]);
  await act(async () => { seen!.close(); });
  expect([seen!.open, sheetClosed.mock.calls.length]).toEqual([false, 1]);
  expect(expand).toHaveBeenLastCalledWith(false);
});

it("a rail's page that loads after main asked opens the same way; a plain ask is the accounts", async () => {
  await mount({ adding: "c@example.test" });
  expect([seen!.open, seen!.adding]).toEqual([true, "c@example.test"]);
  await act(async () => { root?.unmount(); }); root = null;
  await mount({});
  expect([seen!.open, seen!.adding, seen!.note]).toEqual([true, null, null]);
});
