import { afterEach, describe, expect, it, vi } from "vitest";

import { createSkillPromptRouter, skillRoutingText } from "./prompt.ts";
import type { SkillIndexSource, SkillRouter, SkillRouterResult } from "./types.ts";

const skill = (name: string, description: string): SkillIndexSource => ({ name, description });

const pointers = (...names: string[]): SkillRouterResult => ({
  mode: "embedding",
  pointers: names.map((name) => ({ name, description: `${name} description`, score: 1 })),
});

function scriptedRouter() {
  const calls: string[] = [];
  let result: SkillRouterResult = { mode: "none", reason: "no-skills", pointers: [] };
  const router: SkillRouter = {
    route: async (input) => {
      calls.push(input.message);
      return result;
    },
    resetThread: () => {},
  };
  return { router, calls, answer: (next: SkillRouterResult) => { result = next; } };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("skill prompt router", () => {
  it("routes a room turn by its assignment before the latest message", () => {
    expect(skillRoutingText({ assignment: "Invoice the customer", latest: "How is the weather?", turn: "room context" }))
      .toBe("Invoice the customer");
    expect(skillRoutingText({ latest: "Mentioned by Lead: save the cut steps", turn: "room context" }))
      .toBe("Mentioned by Lead: save the cut steps");
    expect(skillRoutingText({ latest: "How is the weather?", turn: "room context" })).toBe("How is the weather?");
    expect(skillRoutingText({ turn: "room context" })).toBe("room context");
  });

  it("keeps an identical turn's selection and forgets it when the index changes", async () => {
    let sources = [skill("alpha", "chases invoices")];
    const { router, calls, answer } = scriptedRouter();
    const select = createSkillPromptRouter({ router, store: { sources: () => sources } });
    answer(pointers("alpha"));

    expect(await select.select({ botId: "bot", threadId: "thread", message: "invoice" }))
      .toEqual({ names: ["alpha"], routed: true });
    answer(pointers("beta"));
    expect(await select.select({ botId: "bot", threadId: "thread", message: "invoice" }))
      .toEqual({ names: ["alpha"], routed: true });
    expect(calls).toHaveLength(1);

    sources = [skill("alpha", "renamed")];
    expect((await select.select({ botId: "bot", threadId: "thread", message: "invoice" })).names).toEqual(["beta"]);
    expect(calls).toHaveLength(2);
  });

  it("keeps distinct messages and conversations apart", async () => {
    const { router, calls, answer } = scriptedRouter();
    const select = createSkillPromptRouter({ router, store: { sources: () => [skill("alpha", "one")] } });
    answer(pointers("alpha"));
    await select.select({ botId: "bot", threadId: "one", message: "first" });
    await select.select({ botId: "bot", threadId: "one", message: "second" });
    await select.select({ botId: "bot", threadId: "two", message: "first" });
    expect(calls).toHaveLength(3);
  });

  it("falls back to the full index when the router fails or times out", async () => {
    const broken = createSkillPromptRouter({
      router: { route: async () => { throw new Error("index down"); }, resetThread: () => {} },
      store: { sources: () => [skill("alpha", "one")] },
    });
    expect(await broken.select({ botId: "bot", message: "invoice" })).toEqual({ names: [], routed: false });

    vi.useFakeTimers();
    const slow = createSkillPromptRouter({
      router: { route: () => new Promise(() => {}), resetThread: () => {} },
      store: { sources: () => [skill("alpha", "one")] },
      timeoutMs: 20,
    });
    const pending = slow.select({ botId: "bot", message: "invoice" });
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toEqual({ names: [], routed: false });
  });

  it("tells a route that resolved after the timeout not to keep its result", async () => {
    vi.useFakeTimers();
    let abandonedAtResolve: boolean | undefined;
    const select = createSkillPromptRouter({
      router: {
        route: async (input) => {
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          abandonedAtResolve = input.keep?.();
          return pointers("alpha");
        },
        resetThread: () => {},
      },
      store: { sources: () => [skill("alpha", "one")] },
      timeoutMs: 20,
    });
    const pending = select.select({ botId: "bot", message: "invoice" });
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toEqual({ names: [], routed: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(abandonedAtResolve).toBe(false);
  });

  it("tells a route whose index moved not to keep its result", async () => {
    let sources = [skill("alpha", "one")];
    let keep: (() => boolean) | undefined;
    const select = createSkillPromptRouter({
      router: {
        route: async (input) => {
          sources = [skill("alpha", "renamed")];
          keep = input.keep;
          return pointers("alpha");
        },
        resetThread: () => {},
      },
      store: { sources: () => sources },
    });
    expect(await select.select({ botId: "bot", message: "invoice" })).toEqual({ names: [], routed: false });
    expect(keep?.()).toBe(false);
  });

  it("keeps the full index when a fallback ranked nothing, and trusts an empty embedding result", async () => {
    const { router, answer } = scriptedRouter();
    const select = createSkillPromptRouter({ router, store: { sources: () => [skill("alpha", "one")] } });
    answer({ mode: "fallback", reason: "provider-error", pointers: [] });
    expect(await select.select({ botId: "bot", message: "zzz" })).toEqual({ names: [], routed: false });
    answer(pointers());
    expect(await select.select({ botId: "bot", message: "anything" })).toEqual({ names: [], routed: true });
  });

  it("does not route an empty message", async () => {
    const { router, calls } = scriptedRouter();
    const select = createSkillPromptRouter({ router, store: { sources: () => [] } });
    expect(await select.select({ botId: "bot", message: "  " })).toEqual({ names: [], routed: false });
    expect(calls).toEqual([]);
  });
});
