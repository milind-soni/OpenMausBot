// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstallView } from "../../../shared/server-setup.ts";
import { setLocale } from "@/lib/i18n";
import { ServerSetup } from "./ServerSetup";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const done = (over: Partial<InstallView> = {}): InstallView => ({
  status: "done", target: "maus@203.0.113.7", name: "Hetzner box", notes: [], machine: { user: "maus", os: "Linux", arch: "x86_64" },
  steps: { connect: "done", check: "done", install: "done", start: "done", pair: "done" }, result: { id: "hetzner", name: "Hetzner box", version: "0.1.194" }, ...over,
});
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

function mount(view: InstallView, workspaces: Record<string, unknown> = {}) {
  const onFinished = vi.fn();
  (window as unknown as { ogb: unknown }).ogb = {
    serverInstall: { hosts: async () => [], onState: (cb: (next: InstallView) => void) => { cb(view); return () => {}; }, cancel: async () => ({ ...view, status: "idle" }), start: vi.fn() },
    workspaces,
  };
  act(() => root.render(createElement(ServerSetup, { advanced: false, manual: null, byHand: false, onByHand: () => {}, onFinished })));
  return { onFinished };
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  delete (window as unknown as { ogb?: unknown }).ogb;
});

it("Ready says it runs on its own only when it does", async () => {
  mount(done());
  await settle();
  const ready = host.querySelector("[data-setup-ready]")!;
  expect(ready.querySelector("[data-setup-ready-line]")?.textContent).toBe("It runs on its own and stays connected to this app. Open it to sign in an AI there and add your phone.");
  expect(ready.querySelector("[data-setup-linger]")).toBeNull();
});

it("without linger, Ready says only that it runs while this app is connected, and gives the admin's command for that user", async () => {
  mount(done({ notes: ["linger"] }));
  await settle();
  const ready = host.querySelector("[data-setup-ready]")!;
  expect(ready.textContent).not.toContain("runs on its own and stays connected");
  expect(ready.querySelector("[data-setup-ready-line]")?.textContent).toBe("Open it to sign in an AI there and add your phone.");
  expect(ready.querySelector("[data-setup-linger] p")?.textContent).toBe("Hetzner box runs while this app is connected to it. To keep it running on its own, ask an admin of that machine to run:");
  expect(ready.textContent).toContain("sudo loginctl enable-linger maus");
  expect(ready.textContent).not.toContain("$USER");
});

it("without linger or a known user, Ready names the setting for an admin instead of promising a command", async () => {
  mount(done({ notes: ["linger"], target: "garage-alias", machine: { os: "Linux", arch: "x86_64" } }));
  await settle();
  const linger = host.querySelector("[data-setup-linger]")!;
  expect(linger.textContent).toBe("Hetzner box runs while this app is connected to it. To keep it running on its own, ask an admin of that machine to turn on lingering (loginctl enable-linger) for the account it runs as.");
  expect(linger.textContent).not.toMatch(/run:$/);
});

it("Make … my home on Ready asks first with the same question as Your computers, and only yes starts the move", async () => {
  const makeHome = vi.fn(async () => ({ started: true }));
  const { onFinished } = mount(done(), { homeOffers: async () => ["hetzner"], makeHome, places: async () => ({ places: [], add: {} }) });
  await settle();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-setup-home]")!.click());
  const dialog = document.body.querySelector("[role=alertdialog]");
  expect(dialog?.querySelector("h2")?.textContent).toBe("Make Hetzner box my home");
  expect(dialog?.textContent).toContain("To go back, remove Hetzner box from that list");
  expect(makeHome).not.toHaveBeenCalled();
  const yes = [...document.body.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((button) => button.textContent === "Move my bots")!;
  await act(async () => yes.click());
  await settle();
  expect(makeHome).toHaveBeenCalledWith("hetzner");
  expect(onFinished).toHaveBeenCalledWith("hetzner");
});
