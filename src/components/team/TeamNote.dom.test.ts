// @vitest-environment happy-dom
// What the app itself says in a team's chat: why an answer stopped, that it was done in part, and its notices.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { LOCAL_VIEWER } from "@/lib/onboarding";
import { BotEditorStore, initialState, type AppState, type Message } from "@/state/store";
import { failedTurnTool } from "../../../shared/failed-turn";

vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "linux" }, localComputer: { available: false } }, ready: true }),
}));

const { ErrorRow, FailedTurnRow } = await import("../FailedTurnRow");
const { StatusActivityRow } = await import("../StatusActivityRow");
const { PageViewerContext } = await import("@/lib/cloud-sign-in");

let root: Root, host: HTMLDivElement;
const dispatch = vi.fn();
async function draw(row: ReactNode, { layout = true, role = "admin" }: { layout?: boolean; role?: "admin" | "member" } = {}) {
  const state = { ...initialState, config: { ...initialState.config, team: { id: "acme", name: "Acme" }, features: { teamLayout: layout } } } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(PageViewerContext.Provider, { value: { ...LOCAL_VIEWER, hosted: true, teamRole: role } as never }, row),
  })));
}
const q = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const note = () => q("[data-team-note]");
const buttons = () => [...host.querySelectorAll("button")].map((button) => button.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setLocale("en");
  dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("says a failure as a sentence, with one button, and turns grey once it is past", async () => {
  const again = vi.fn();
  await draw(createElement(ErrorRow, { message: "no activity for 20 minutes", onRetry: again }));
  expect(note()!.dataset).toMatchObject({ teamNote: "failed", errorRow: "current" });
  expect(q("[data-team-note] p")!.className).toContain("first-letter:uppercase");
  expect(buttons()).toEqual(["Retry"]);
  await act(async () => q("button")!.click());
  expect(again).toHaveBeenCalledOnce();
  await draw(createElement(ErrorRow, { message: "no activity for 20 minutes", quiet: true }));
  expect(note()!.dataset).toMatchObject({ teamNote: "quiet", errorRow: "past" });
  expect(buttons()).toEqual([]);
});

it("keeps the cause of a half-done turn folded", async () => {
  await draw(createElement(FailedTurnRow, { tool: failedTurnTool("The step read_file failed.", { terminal: true, partial: true }), engine: undefined, onRetry: vi.fn() }));
  expect(note()!.dataset.teamNote).toBe("partly");
  expect(q<HTMLDetailsElement>("details")!.open).toBe(false);
  expect(q("details")!.textContent).toContain("The step read_file failed.");
});

const notice = (setup: boolean) => ({ id: "n", role: "bot", kind: "activity", at: 1, tool: { name: "notice: you're signed out of Claude", ok: true, ...(setup ? { setup: true } : {}) } }) as unknown as Message;

it("offers signing in only to someone who can", async () => {
  await draw(createElement(StatusActivityRow, { message: notice(true) }));
  expect(buttons()).toEqual(["Sign in"]);
  await act(async () => q("button")!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "engines" });
  await draw(createElement(StatusActivityRow, { message: notice(true) }), { role: "member" });
  expect(note()!.textContent).toContain("signed out of Claude");
  expect(buttons()).toEqual([]);
});

it("says a plain notice without a card, and leaves every row as it was in the earlier layout", async () => {
  await draw(createElement(StatusActivityRow, { message: notice(false) }));
  expect(note()).toBeNull();
  expect(q("[role=status]")!.className).not.toContain("border");
  await draw(createElement(ErrorRow, { message: "no activity" }), { layout: false });
  expect(note()).toBeNull();
  expect(q("[data-error-row]")!.className).toContain("border-danger/30");
  await draw(createElement(StatusActivityRow, { message: notice(false) }), { layout: false });
  expect(q("[role=status]")!.className).toContain("border");
});
