import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { skillLibraryEvents } from "../skill-library.ts";
import { createFakeEmbeddingProvider } from "./fake-provider.ts";
import { createSkillIndexStore, invalidateOnAssignedSkills } from "./index-store.ts";

const skill = (name: string, description: string) => ({ name, description });

describe("skill index store", () => {
  it("merges the bot's skills with the global index and lets the bot shadow a name", async () => {
    let globalLoads = 0;
    let botLoads = 0;
    const store = createSkillIndexStore({
      provider: createFakeEmbeddingProvider(),
      loadGlobalSkills: () => {
        globalLoads += 1;
        return [skill("shared", "global copy"), skill("news", "global news")];
      },
      loadBotSkills: () => {
        botLoads += 1;
        return [skill("shared", "bot copy")];
      },
      events: false,
    });
    const first = await store.index("a");
    const second = await store.index("b");
    expect(first.map((entry) => [entry.name, entry.scope, entry.description])).toEqual([
      ["shared", "bot", "bot copy"],
      ["news", "global", "global news"],
    ]);
    expect(second.map((entry) => entry.name)).toEqual(["shared", "news"]);
    expect(globalLoads).toBe(1);
    expect(botLoads).toBe(2);
  });

  it("reuses the cached index and only embeds text that changed", async () => {
    let skills = [skill("a", "old"), skill("b", "steady")];
    const provider = createFakeEmbeddingProvider();
    const store = createSkillIndexStore({ provider, loadBotSkills: () => skills, events: false });
    await store.index("bot");
    await store.index("bot");
    expect(provider.embedded).toHaveLength(2);

    store.invalidate("bot");
    await store.index("bot");
    expect(provider.embedded).toHaveLength(2);

    skills = [skill("a", "new"), skill("b", "steady")];
    store.invalidate("bot");
    const rebuilt = await store.index("bot");
    expect(provider.embedded).toHaveLength(3);
    expect(rebuilt[0]!.description).toBe("new");
  });

  it("coalesces concurrent builds", async () => {
    const provider = createFakeEmbeddingProvider();
    const store = createSkillIndexStore({ provider, loadBotSkills: () => [skill("a", "one")], events: false });
    await Promise.all([store.index("bot"), store.index("bot")]);
    expect(provider.embedded).toEqual(["a\none"]);
  });

  it("keeps a newer build pending when an older invalidated build settles", async () => {
    const resolvers: Array<(vectors: number[][]) => void> = [];
    const provider = {
      model: "deferred",
      embed: (texts: string[]) => new Promise<number[][]>((resolve) => {
        resolvers.push((vectors) => resolve(texts.map((_, index) => vectors[index] ?? [1, 0])));
      }),
    };
    const store = createSkillIndexStore({ provider, loadBotSkills: () => [skill("a", "one")], events: false });
    const first = store.index("bot");
    store.invalidate("bot");
    const second = store.index("bot");
    resolvers[0]!([[1, 0]]);
    await first;
    expect(store.index("bot")).toBe(second);
    resolvers[1]!([[1, 0]]);
    await second;
  });

  it("invalidates a bot's index only when its assigned skills change", async () => {
    let assignedSkills = ["alpha"];
    const listeners: Array<(change: { type: string; botId?: string }) => void> = [];
    const invalidated: string[] = [];
    invalidateOnAssignedSkills({
      onChange: (listener) => {
        listeners.push(listener);
        return () => {};
      },
      bot: () => ({ assignedSkills }),
    }, (botId) => invalidated.push(botId));
    const change = () => listeners.forEach((listener) => listener({ type: "bot", botId: "bot" }));
    change();
    change();
    assignedSkills = ["alpha", "bravo"];
    change();
    listeners[0]!({ type: "suggestions", botId: "bot" });
    expect(invalidated).toEqual(["bot", "bot"]);
  });

  it("rebuilds after a library invalidation event and stops after dispose", async () => {
    const events = new EventEmitter();
    let loads = 0;
    const store = createSkillIndexStore({
      provider: createFakeEmbeddingProvider(),
      loadBotSkills: () => {
        loads += 1;
        return [skill("a", "one")];
      },
      events,
    });
    await store.index("bot");
    events.emit("invalidate", { kind: "update", name: "a" });
    await store.index("bot");
    expect(loads).toBe(2);
    store.dispose();
    events.emit("invalidate", { kind: "update", name: "a" });
    await store.index("bot");
    expect(loads).toBe(2);
  });

  it("listens to the skills library's own events by default", async () => {
    let loads = 0;
    const store = createSkillIndexStore({
      provider: createFakeEmbeddingProvider(),
      loadBotSkills: () => {
        loads += 1;
        return [skill("a", "one")];
      },
    });
    await store.index("bot");
    skillLibraryEvents.emit("invalidate", { kind: "install", name: "a" });
    await store.index("bot");
    expect(loads).toBe(2);
    store.dispose();
  });

  it("invalidates only the bots named by a share event", async () => {
    const events = new EventEmitter();
    let globalLoads = 0;
    let botLoads = 0;
    const store = createSkillIndexStore({
      provider: createFakeEmbeddingProvider(),
      loadGlobalSkills: () => {
        globalLoads += 1;
        return [skill("global", "everyone")];
      },
      loadBotSkills: () => {
        botLoads += 1;
        return [skill("own", "mine")];
      },
      events,
    });
    await store.index("a");
    await store.index("b");
    events.emit("invalidate", { kind: "share", name: "own", botIds: ["a"] });
    await store.index("a");
    await store.index("b");
    expect(botLoads).toBe(3);
    expect(globalLoads).toBe(1);
    store.dispose();
  });

  it("keeps its sources when the provider fails and recovers on the next build", async () => {
    const provider = createFakeEmbeddingProvider();
    const store = createSkillIndexStore({ provider, loadBotSkills: () => [skill("a", "one")], events: false });
    provider.fail();
    await expect(store.index("bot")).rejects.toThrow("fake embedding failure");
    expect(store.sources("bot")).toHaveLength(1);
    provider.recover();
    await expect(store.index("bot")).resolves.toHaveLength(1);
  });

  it("rejects vectors the provider cannot use", async () => {
    const store = createSkillIndexStore({
      provider: { model: "empty", embed: async (texts) => texts.map(() => []) },
      loadBotSkills: () => [skill("a", "one")],
      events: false,
    });
    await expect(store.index("bot")).rejects.toThrow("empty or non-finite vector");
  });
});
