// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withSidebarMove } from "./sidebar-move";

type Started = { update: () => void; ready: Promise<void>; finish: () => void; skip: () => void; names: string[] };
let started: Started[];

const rows = (...ids: string[]) => {
  document.body.innerHTML = ids.map((id) => `<div data-sidebar-bot-row="${id}"></div>`).join("");
  return [...document.querySelectorAll<HTMLElement>("[data-sidebar-bot-row]")];
};
const names = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-bot-row]")].map((row) => row.style.viewTransitionName);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  started = [];
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: (update: () => void) => {
      let finish!: () => void;
      let rejectReady!: (cause: unknown) => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const ready = new Promise<void>((_, reject) => { rejectReady = reject; });
      const skip = () => { rejectReady(new DOMException("Skipped", "AbortError")); finish(); };
      const entry: Started = { update, ready, finish, skip, names: names() };
      started.push(entry);
      return { ready, finished, updateCallbackDone: Promise.resolve(), skipTransition: skip };
    },
  });
});
afterEach(() => {
  delete (document as { startViewTransition?: unknown }).startViewTransition;
  delete document.documentElement.dataset.reducedMotion;
  document.body.innerHTML = "";
});

describe("withSidebarMove", () => {
  it("runs the change at once, with no transition, under reduced motion", () => {
    document.documentElement.dataset.reducedMotion = "true";
    const update = vi.fn();
    withSidebarMove(update);
    expect(update).toHaveBeenCalledOnce();
    expect(started).toHaveLength(0);
  });

  it("names each bot once, so a bot drawn twice or ids that sanitise alike never abort the transition", () => {
    rows("scout", "scout", "cloud:a", "cloud-a");
    withSidebarMove(() => {});
    const [first] = started;
    expect(first!.names).toEqual(["sidebar-bot-scout", "", "sidebar-bot-cloud-a", "sidebar-bot-cloud-a-2"]);
    expect(new Set(first!.names.filter(Boolean)).size).toBe(3);
  });

  it("keeps a bot's name across the change, then clears the names when it ends", async () => {
    rows("a", "b");
    withSidebarMove(() => rows("b", "a"));
    started[0]!.update();
    expect(names()).toEqual(["sidebar-bot-b", "sidebar-bot-a"]);
    started[0]!.finish();
    await settle();
    expect(names()).toEqual(["", ""]);
  });

  it("leaves the newer move's names in place when an older one ends, and swallows a skipped transition", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    rows("a", "b");
    withSidebarMove(() => {});
    withSidebarMove(() => {});
    started[0]!.skip();
    await settle();
    expect(names()).toEqual(["sidebar-bot-a", "sidebar-bot-b"]);
    started[1]!.finish();
    await settle();
    expect(names()).toEqual(["", ""]);
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
