// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudCopyState, CloudSendNotice, CloudSendPageBridge } from "../../electron/cloud-send.mjs";
import { setLocale } from "@/lib/i18n";
import { CloudSendStrip } from "./CloudSendStrip";
import { CloudCopySettings } from "./CopyToMyCloud";

let container: HTMLDivElement, root: Root;
const base: CloudSendNotice = { ready: true, bots: [], updatedBots: [], skills: 0, logins: 0, onePassword: false, settings: 0, signature: "", dismissed: false, running: false, last: null, whole: null };
const idle: CloudCopyState = { available: true, running: false, last: null };
let listeners: Array<(notice: CloudSendNotice) => void> = [];
const page = {
  notice: vi.fn(async (): Promise<CloudSendNotice> => base), dismiss: vi.fn(async () => base), onNotice: vi.fn((listener: (notice: CloudSendNotice) => void) => { listeners.push(listener); return () => {}; }),
  copyState: vi.fn(async (): Promise<CloudCopyState> => idle), copyPreview: vi.fn(async () => ({ bots: 3, chats: 41, automations: 5 })), copyStart: vi.fn(async (): Promise<CloudCopyState> => ({ ...idle, running: true })),
  copyDecline: vi.fn(async (): Promise<CloudCopyState> => idle), copySeen: vi.fn(async (): Promise<CloudCopyState> => idle), openMyCloud: vi.fn(async () => {}),
};
const q = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const button = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === label) ?? null;
const click = async (element: HTMLElement | null) => { expect(element).toBeTruthy(); await act(async () => element!.click()); };
const strip = async (notice: CloudSendNotice, cloudHome = false) => { page.notice.mockResolvedValue(notice); await act(async () => root.render(createElement(CloudSendStrip, { cloudHome }))); await act(async () => {}); };
const settings = async (state: CloudCopyState) => { page.copyState.mockResolvedValue(state); await act(async () => root.render(createElement(CloudCopySettings, { bridge: page as CloudSendPageBridge }))); await act(async () => { for (const listener of listeners) listener(base); }); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  listeners = [];
  window.ogb = { cloudSendPage: page } as never;
  for (const fn of Object.values(page)) fn.mockClear();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

it("the offer asks to copy, says what stays, and \"Not now\" tells main so it is never asked again", async () => {
  await strip({ ...base, copy: { phase: "offer" } });
  expect(document.body.textContent).toContain("Copy your bots to My Cloud?");
  expect(document.body.textContent).toContain("Nothing changes on this computer: your bots stay here and keep working.");
  expect(document.body.textContent).toContain("arrive switched off on My Cloud");
  expect(q("[data-copy-preview]")!.textContent).toBe("To copy now: bots 3, chats 41, automations 5.");
  expect(document.body.textContent).toContain("You can copy them later in Settings → Import & export → Copy to My Cloud.");
  expect(q("[data-move-everything]"), "nothing offers a move").toBeNull();
  await click(button("Not now"));
  expect(page.copyDecline).toHaveBeenCalledTimes(1);
  expect(page.copyStart).not.toHaveBeenCalled();
  expect(q('[data-copy-offer="asked"]')).toBeNull();
});

it("saying yes starts the copy once and closes the offer", async () => {
  await strip({ ...base, copy: { phase: "offer" } });
  await click(button("Copy my bots"));
  expect(page.copyStart).toHaveBeenCalledTimes(1);
  expect(page.copyDecline).not.toHaveBeenCalled();
  expect(q('[data-copy-offer="asked"]')).toBeNull();
});

it("a start main refuses is said in the offer, which stays open", async () => {
  page.copyStart.mockRejectedValueOnce(new Error("Error invoking remote method 'cloud-copy:start': Error: This computer's bots can't be copied to My Cloud right now. Check that My Cloud is ready, then try again."));
  await strip({ ...base, copy: { phase: "offer" } });
  await click(button("Copy my bots"));
  expect(q('[data-copy-offer="asked"] [role="alert"]')!.textContent).toContain("can't be copied to My Cloud right now");
});

it("My Cloud's page is never offered the copy and never shows its line", async () => {
  await strip({ ...base, copy: { phase: "offer" } }, true);
  expect(document.body.textContent).not.toContain("Copy your bots to My Cloud?");
  await strip({ ...base, copy: { phase: "copying", step: "copy" } }, true);
  expect(q("[data-copy-line]")).toBeNull();
});

it("the line says how the copy goes; done, it names what is on here and opens My Cloud; stopped, Try again copies again; closing it tells main", async () => {
  await strip({ ...base, copy: { phase: "copying", step: "chats", progress: { done: 3, total: 10 } } });
  expect(q("[data-copy-line]")!.textContent).toContain("Copying your chats to My Cloud… 3 of 10");
  expect(button("Close")).toBeNull();
  await act(async () => { for (const listener of listeners) listener({ ...base, copy: { phase: "done", at: 1, wereOn: ["Morning brief"], wereOnMore: 0, signIns: [], theirs: [], filesKept: 0, left: [] } }); });
  expect(q('[data-copy-line="done"]')!.textContent).toContain("These are on here: Morning brief.");
  await click(button("Open My Cloud"));
  expect(page.openMyCloud).toHaveBeenCalledTimes(1);
  await click(button("Close"));
  expect(page.copySeen).toHaveBeenCalledTimes(1);
  await act(async () => { for (const listener of listeners) listener({ ...base, copy: { phase: "failed", at: 2, error: "My Cloud did not answer." } }); });
  await click(button("Try again"));
  expect(page.copyStart).toHaveBeenCalledTimes(1);
});

it("Settings has the button only when a copy can run; it asks first, with no \"Not now\" to remember", async () => {
  await settings({ available: false, running: false, last: null });
  expect(q("[data-cloud-copy-start]"), "hidden for someone with a move's journal or no Cloud").toBeNull();
  // A move that began here and waits has no line of its own: the row is there, its button off, with the reason and the way out.
  await settings({ available: false, running: false, held: true, last: null });
  expect((q("[data-cloud-copy-start]") as HTMLButtonElement).disabled).toBe(true);
  expect(q("[data-cloud-copy-held]")!.textContent).toBe("A move to My Cloud started on this computer and is on hold, so its bots can't be copied now. To copy them, first turn on “Keep this computer's bots on this computer”.");
  await settings(idle);
  expect(q("[data-cloud-copy-held]")).toBeNull();
  expect(q("[data-cloud-copy-start]")!.textContent).toBe("Copy my bots to My Cloud");
  await click(q("[data-cloud-copy-start]"));
  expect(page.copyStart).not.toHaveBeenCalled();
  expect(q('[data-copy-offer="settings"]')).toBeTruthy();
  expect(document.body.textContent).not.toContain("You can copy them later");
  await click(button("Cancel"));
  expect(page.copyDecline, "closing it is not a kept no").not.toHaveBeenCalled();
  await click(q("[data-cloud-copy-start]"));
  await click(button("Copy my bots"));
  expect(page.copyStart).toHaveBeenCalledTimes(1);
});

it("Settings keeps the last copy's outcome with every automation by name, and the button off while one runs", async () => {
  const wereOn = Array.from({ length: 9 }, (_, i) => `Routine ${i + 1}`);
  await settings({ available: true, running: false, last: { ok: true, at: Date.UTC(2026, 0, 5, 12), wereOn, wereOnMore: 0, signIns: ["linear"], theirs: [], filesKept: 0, left: [] } });
  expect(q('[data-cloud-copy="done"]')).toBeTruthy();
  expect(q("[data-cloud-copy-last]")!.textContent).toContain("Last copied");
  expect(q("[data-cloud-copy-result]")!.textContent).toContain("Routine 9");
  await settings({ available: true, running: true, last: null });
  expect((q("[data-cloud-copy-start]") as HTMLButtonElement).disabled).toBe(true);
  await settings({ available: true, running: false, last: { ok: false, at: 1, error: "My Cloud did not answer." } });
  expect(q('[data-cloud-copy="failed"] [role="alert"]')!.textContent).toBe("The copy to My Cloud stopped: My Cloud did not answer. Nothing changed on this computer.");
});

it("a copy that can't run now keeps its last outcome in Settings and shows no button it can't press", async () => {
  await settings({ available: false, running: false, last: { ok: true, at: Date.UTC(2026, 0, 5, 12), wereOn: [], wereOnMore: 0, signIns: [], theirs: ["Nova"], filesKept: 0, left: [] } });
  expect(q('[data-cloud-copy="done"]')).toBeTruthy();
  expect(q("[data-cloud-copy-result]")!.textContent).toContain("Nova");
  expect(q("[data-cloud-copy-start]"), "no button off without a reason beside it").toBeNull();
});
