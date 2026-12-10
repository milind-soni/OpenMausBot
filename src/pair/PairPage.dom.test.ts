// @vitest-environment happy-dom
// A saved server's sign-in page in the app: its way back to This computer goes there on the person's click.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

vi.mock("../lib/session", async original => ({ ...await original<typeof import("../lib/session")>(), readSessionState: vi.fn().mockResolvedValue({ kind: "unauthenticated", error: "" }) }));
vi.mock("../components/DesktopWorkspaceSwitcher", () => ({ DesktopWorkspaceSwitcher: () => null }));
const { PairPage } = await import("./PairPage");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

it("the pairing page of a saved server, in the app, goes back to This computer on click", () => {
  const thisComputer = vi.fn().mockResolvedValue(undefined);
  (window as { ogb?: unknown }).ogb = { app: { version: "1", ownPage: false }, workspaces: { thisComputer } };
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  const back = host.querySelector<HTMLButtonElement>("[data-pair-this-computer]");
  expect(back?.textContent).toBe("Back to This computer");
  back!.click();
  expect(thisComputer).toHaveBeenCalledOnce();
});

it("shows the neutral server label without version or platform to signed-out visitors", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      environmentId: "e1",
      label: "MausBot",
      platform: "linux",
      version: "0.1.200",
      capabilities: { remoteSessions: true, selfUpdate: "operator", emailSignIn: true },
    }),
  }));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent).toBe("Connect to MausBot");
  });
  expect(host.textContent).not.toContain("0.1.200");
  expect(host.textContent).not.toContain("linux");
});
