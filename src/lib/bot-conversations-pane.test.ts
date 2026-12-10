// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const placesState = vi.hoisted(() => ({ places: [] as Array<{ id: string }>, beside: false }));
const mediaCalls = vi.hoisted(() => [] as string[]);

vi.mock("./places", async (importOriginal) => ({
  ...await importOriginal<typeof import("./places")>(),
  usePlaces: () => ({ ...placesState, add: { cloud: false, link: false, address: false } }),
}));

vi.mock("./use-media-query", async (importOriginal) => {
  const original = await importOriginal<typeof import("./use-media-query")>();
  return {
    ...original,
    useMediaQuery: (query: string, fallback = false) => {
      mediaCalls.push(query);
      return fallback;
    },
  };
});

import {
  CONVERSATIONS_DISMISSED_KEY,
  conversationsDismissed,
  setConversationsDismissed,
  useConversationListFit,
  useConversationsDismissed,
} from "./bot-conversations-pane";
import { SIDEBAR_AND_CONVERSATION_LIST_FIT, SIDEBAR_AND_CONVERSATION_LIST_WITH_RAIL_FIT } from "./use-media-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  setConversationsDismissed(false);
  placesState.places = [];
  placesState.beside = false;
  mediaCalls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("bot conversation list dismissal persistence", () => {
  it("persists dismissal globally in localStorage and notifies subscribers", async () => {
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useConversationsDismissed());
      return null;
    }
    await act(async () => { root.render(createElement(Probe)); });
    expect(seen.at(-1)).toBe(false);

    await act(async () => { setConversationsDismissed(true); });
    expect(localStorage.getItem(CONVERSATIONS_DISMISSED_KEY)).toBe("1");
    expect(conversationsDismissed()).toBe(true);
    expect(seen.at(-1)).toBe(true);

    await act(async () => { setConversationsDismissed(false); });
    expect(localStorage.getItem(CONVERSATIONS_DISMISSED_KEY)).toBeNull();
    expect(conversationsDismissed()).toBe(false);
    expect(seen.at(-1)).toBe(false);
  });

  it("falls back to '0' when a storage stub has no removeItem, and to memory when storage throws", () => {
    const map = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
    });
    setConversationsDismissed(true);
    expect(conversationsDismissed()).toBe(true);
    setConversationsDismissed(false);
    expect(map.get(CONVERSATIONS_DISMISSED_KEY)).toBe("0");
    expect(conversationsDismissed()).toBe(false);

    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    });
    setConversationsDismissed(true);
    expect(conversationsDismissed()).toBe(true);
    setConversationsDismissed(false);
    expect(conversationsDismissed()).toBe(false);
  });

  it("uses the session value after a failed write until a write succeeds", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => { throw new Error("full"); },
      removeItem: () => { throw new Error("full"); },
    });
    setConversationsDismissed(true);
    expect(conversationsDismissed()).toBe(true);
    setConversationsDismissed(false);
    expect(conversationsDismissed()).toBe(false);

    const map = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
    });
    setConversationsDismissed(false);
    expect(conversationsDismissed()).toBe(false);
    setConversationsDismissed(true);
    expect(conversationsDismissed()).toBe(true);
  });

  it("does not throw when window lacks addEventListener", async () => {
    const origWindow = globalThis.window;
    vi.stubGlobal("window", {});
    try {
      function Probe() {
        useConversationsDismissed();
        return null;
      }
      await act(async () => { root.render(createElement(Probe)); });
    } finally {
      vi.stubGlobal("window", origWindow);
    }
  });

  it("reacts to cross-tab storage events", async () => {
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useConversationsDismissed());
      return null;
    }
    await act(async () => { root.render(createElement(Probe)); });
    localStorage.setItem(CONVERSATIONS_DISMISSED_KEY, "1");
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: CONVERSATIONS_DISMISSED_KEY, newValue: "1" }));
    });
    expect(seen.at(-1)).toBe(true);
  });
});

describe("useConversationListFit", () => {
  function FitProbe() {
    useConversationListFit();
    return null;
  }

  it("uses the wider media query whenever the places rail is shown (places or beside)", async () => {
    await act(async () => { root.render(createElement(FitProbe)); });
    expect(mediaCalls.at(-1)).toBe(SIDEBAR_AND_CONVERSATION_LIST_FIT);

    placesState.beside = true;
    await act(async () => { root.render(createElement(FitProbe)); });
    expect(mediaCalls.at(-1)).toBe(SIDEBAR_AND_CONVERSATION_LIST_WITH_RAIL_FIT);

    placesState.beside = false;
    placesState.places = [{ id: "p1" }];
    await act(async () => { root.render(createElement(FitProbe)); });
    expect(mediaCalls.at(-1)).toBe(SIDEBAR_AND_CONVERSATION_LIST_WITH_RAIL_FIT);
  });
});
