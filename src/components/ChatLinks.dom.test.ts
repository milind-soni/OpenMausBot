// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { BotEditorStore, initialState, type AppState } from "@/state/store";
import { withConnect } from "./ChatLinks";
import { ConnectHere } from "./lazy-views";

const PAGE = "https://cloud.test/team/acme/apps";

let root: Root, host: HTMLDivElement;
const say = (teamLayout = true) => act(async () => {
  const state = { ...initialState, config: { team: { id: "acme", name: "Acme", cloudPage: "https://cloud.test" }, features: { teamLayout } } } as unknown as AppState;
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  root.render(createElement(BotEditorStore, { value, children: createElement("p", null, "Connect your Gmail here: ", withConnect(PAGE, createElement("a", { href: PAGE }, "your apps"))) }));
});
const shown = () => ({ text: host.textContent, link: host.querySelector("a") !== null, button: host.querySelector("button") !== null });

beforeEach(() => {
  setLocale("en");
  setAdvancedMode(false);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("a link to where a person connects their own account", () => {
  it("keeps its button's place until the button's code is here", async () => {
    const button = await ConnectHere.preload();
    let arrive!: () => void;
    vi.spyOn(ConnectHere, "preload").mockReturnValue(new Promise((done) => { arrive = () => done(button); }));
    await say();
    const words = "Connect your Gmail here: Connect";
    expect(shown()).toEqual({ text: words, link: false, button: false });
    await act(async () => arrive());
    expect(shown()).toEqual({ text: words, link: false, button: true });
  });

  it("never turns a foreign link that merely ends in a team path into a Connect button", async () => {
    const button = await ConnectHere.preload();
    const preload = vi.spyOn(ConnectHere, "preload").mockResolvedValue(button);
    for (const href of ["https://evil.example/team/acme/apps", "https://evil.example/x/team/acme", "javascript:alert(1)//team/acme/apps", "/team/acme/apps"]) {
      await act(async () => {
        const state = { ...initialState, config: { team: { id: "acme", name: "Acme", cloudPage: "https://cloud.test" }, features: { teamLayout: true } } } as unknown as AppState;
        const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
        root.render(createElement(BotEditorStore, { value, children: createElement("p", null, withConnect(href, createElement("a", { href }, "your apps"))) }));
      });
      expect(shown(), href).toMatchObject({ link: true, button: false });
    }
    expect(preload).not.toHaveBeenCalled();
  });

  it("stays a link when that code can't be loaded, and outside the team layout", async () => {
    vi.spyOn(ConnectHere, "preload").mockRejectedValue(new TypeError("Failed to fetch dynamically imported module"));
    await say();
    expect(shown()).toMatchObject({ link: true, button: false });
    vi.restoreAllMocks();
    await say(false);
    expect(shown()).toMatchObject({ link: true, button: false });
  });
});
