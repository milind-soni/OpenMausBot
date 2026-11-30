import { describe, expect, it } from "vitest";

import { createFakeEmbeddingProvider } from "./fake-provider.ts";
import { DEDUP_TURNS, createSkillRouter, shouldRerank } from "./router.ts";
import type { SkillIndexEntry, SkillIndexSource, SkillIndexStore } from "./types.ts";

const QUERY: readonly number[] = [1, 0];

function entry(name: string, score: number, description = `${name} description`): SkillIndexEntry {
  const clamped = Math.min(1, Math.max(0, score));
  return {
    name,
    description,
    scope: "bot",
    text: `${name}\n${description}`,
    embedding: [clamped, Math.sqrt(1 - clamped * clamped)],
  };
}

function storeWith(entries: readonly SkillIndexEntry[], sources?: readonly SkillIndexSource[]): SkillIndexStore {
  return {
    sources: () => sources ?? entries.map(({ name, description }) => ({ name, description })),
    index: async () => entries,
    invalidate: () => {},
    dispose: () => {},
  };
}

const queryProvider = (vector: readonly number[] = QUERY) => ({
  model: "query-test",
  embed: async (texts: string[]) => texts.map(() => [...vector]),
});

describe("skill router selection", () => {
  it("keeps only scores above max(mean + 1.5 sigma, 0.35)", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("clear", 1), entry("a", 0), entry("b", 0), entry("c", 0), entry("d", 0)]),
    });
    const result = await router.route({ botId: "bot", message: "anything" });
    expect(result.mode).toBe("embedding");
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["clear"]);
  });

  it("keeps the 0.35 floor when every score is close", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.3), entry("b", 0.3), entry("c", 0.3)]),
    });
    expect((await router.route({ botId: "bot", message: "anything" })).pointers).toEqual([]);
  });

  it("returns at most three pointers", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.36), entry("b", 0.36), entry("c", 0.36), entry("d", 0.36), entry("e", 0.36)]),
    });
    const result = await router.route({ botId: "bot", message: "anything" });
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["a", "b", "c"]);
  });

  it("sorts threshold survivors by cosine before the three-item limit", async () => {
    const zeros = Array.from({ length: 16 }, (_, index) => entry(`zero-${index}`, 0));
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.9), entry("b", 0.92), entry("c", 0.94), entry("z", 1), ...zeros]),
    });
    const result = await router.route({ botId: "bot", message: "anything" });
    expect(result.pointers.map((pointer) => [pointer.name, pointer.score])).toEqual([
      ["z", 1],
      ["c", 0.94],
      ["b", 0.92],
    ]);
  });

  it("breaks equal scores by name", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("d", 0.36), entry("c", 0.36), entry("b", 0.36), entry("a", 0.36), entry("e", 0.36)]),
    });
    expect((await router.route({ botId: "bot", message: "anything" })).pointers.map((pointer) => pointer.name))
      .toEqual(["a", "b", "c"]);
  });

  it("reranks four close candidates by lexical overlap and slices the result", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([
        entry("alpha", 0.6), entry("bravo", 0.6), entry("charlie", 0.6), entry("delta", 0.6, "answers about delta"),
      ]),
    });
    const result = await router.route({ botId: "bot", message: "delta" });
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["delta", "alpha", "bravo"]);
  });

  it("does not rerank a small pool or a clear winner", async () => {
    const small = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.6), entry("b", 0.6), entry("c", 0.6)]),
    });
    const clear = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.7), entry("b", 0.7), entry("c", 0.7), entry("d", 0.7)]),
    });
    expect((await small.route({ botId: "bot", message: "charlie" })).pointers.map((pointer) => pointer.name))
      .toEqual(["a", "b", "c"]);
    expect((await clear.route({ botId: "bot", message: "delta" })).pointers.map((pointer) => pointer.name))
      .toEqual(["a", "b", "c"]);
  });

  it("closes the rerank gate on a clear top or a wide spread", () => {
    expect(shouldRerank([0.5, 0.5, 0.55, 0.59])).toBe(true);
    expect(shouldRerank([0.5, 0.5, 0.55, 0.61])).toBe(false);
    expect(shouldRerank([0.7, 0.7, 0.7, 0.7])).toBe(false);
    expect(shouldRerank([0.6, 0.6, 0.6])).toBe(false);
  });

  it("keeps cosine order when a rerank finds no shared word", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.6), entry("b", 0.6), entry("c", 0.6), entry("d", 0.6)]),
    });
    expect((await router.route({ botId: "bot", message: "zulu" })).pointers.map((pointer) => pointer.name))
      .toEqual(["a", "b", "c"]);
  });
});

describe("skill router dedup", () => {
  it("keeps a selected skill out of the pool until the window passes", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("clear", 1), entry("a", 0), entry("b", 0), entry("c", 0), entry("d", 0)]),
    });
    const names = async (turn: number) => (await router.route({ botId: "bot", message: `turn ${turn}` })).pointers.map((pointer) => pointer.name);
    expect(await names(1)).toEqual(["clear"]);
    for (let turn = 2; turn < 1 + DEDUP_TURNS; turn += 1) expect(await names(turn)).toEqual([]);
    expect(await names(1 + DEDUP_TURNS)).toEqual(["clear"]);
  });

  it("moves through the remaining candidates before repeating", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("a", 0.6), entry("b", 0.6), entry("c", 0.6), entry("d", 0.6)]),
    });
    expect((await router.route({ botId: "bot", message: "one" })).pointers.map((pointer) => pointer.name)).toEqual(["a", "b", "c"]);
    expect((await router.route({ botId: "bot", message: "two" })).pointers.map((pointer) => pointer.name)).toEqual(["d"]);
    expect((await router.route({ botId: "bot", message: "three" })).pointers).toEqual([]);
    expect((await router.route({ botId: "bot", message: "four" })).pointers).toEqual([]);
    expect((await router.route({ botId: "bot", message: "five" })).pointers.map((pointer) => pointer.name)).toEqual(["a", "b", "c"]);
  });

  it("tracks each conversation separately and resets on request", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("clear", 1), entry("a", 0), entry("b", 0), entry("c", 0), entry("d", 0)]),
    });
    expect((await router.route({ botId: "bot", threadId: "one", message: "x" })).pointers).toHaveLength(1);
    expect((await router.route({ botId: "bot", threadId: "two", message: "x" })).pointers).toHaveLength(1);
    expect((await router.route({ botId: "bot", threadId: "one", message: "x" })).pointers).toEqual([]);
    router.resetThread("one");
    expect((await router.route({ botId: "bot", threadId: "one", message: "x" })).pointers).toHaveLength(1);
  });

  it("keeps a shared room thread's dedup state per bot", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([entry("clear", 1), entry("a", 0), entry("b", 0), entry("c", 0), entry("d", 0)]),
    });
    const names = async (botId: string) =>
      (await router.route({ botId, threadId: "room", message: "x" })).pointers.map((pointer) => pointer.name);
    expect(await names("first")).toEqual(["clear"]);
    expect(await names("second")).toEqual(["clear"]);
    expect(await names("first")).toEqual([]);
  });

  it("dedups fallback pointers too", async () => {
    const router = createSkillRouter({
      provider: queryProvider(),
      store: storeWith([], [{ name: "invoice-reminders", description: "Chases unpaid invoices by email." }]),
    });
    const route = () => router.route({ botId: "bot", message: "chase unpaid invoices", enabled: false });
    expect((await route()).pointers.map((pointer) => pointer.name)).toEqual(["invoice-reminders"]);
    expect((await route()).pointers).toEqual([]);
  });
});

describe("skill router fallback", () => {
  const sources: SkillIndexSource[] = [
    { name: "invoice-reminders", description: "Chases unpaid invoices by email." },
    { name: "pdf", description: "Reads and fills PDF files." },
    { name: "calendar", description: "Books calendar slots." },
  ];

  it("ranks by shared words when disabled, without embedding", async () => {
    const provider = createFakeEmbeddingProvider();
    const router = createSkillRouter({ provider, store: storeWith([entry("a", 1)], sources) });
    const result = await router.route({ botId: "bot", message: "chase unpaid invoices", enabled: false });
    expect(result.mode).toBe("fallback");
    expect(result.reason).toBe("disabled");
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["invoice-reminders"]);
    expect(provider.embedded).toEqual([]);
  });

  it("ranks by shared words when the provider fails", async () => {
    const provider = createFakeEmbeddingProvider();
    const router = createSkillRouter({ provider, store: storeWith([entry("a", 1)], sources) });
    provider.fail();
    const result = await router.route({ botId: "bot", message: "chase unpaid invoices" });
    expect(result.mode).toBe("fallback");
    expect(result.reason).toBe("provider-error");
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["invoice-reminders"]);
  });

  it("ranks by shared words when the index cannot be built", async () => {
    const store = storeWith([], sources);
    store.index = async () => {
      throw new Error("index down");
    };
    const router = createSkillRouter({ provider: queryProvider(), store });
    const result = await router.route({ botId: "bot", message: "chase unpaid invoices" });
    expect(result.mode).toBe("fallback");
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["invoice-reminders"]);
  });

  it("ranks by shared words when the query vector is unusable", async () => {
    const router = createSkillRouter({
      provider: { model: "wrong-size", embed: async (texts) => texts.map(() => []) },
      store: storeWith([entry("a", 1)], sources),
    });
    const result = await router.route({ botId: "bot", message: "chase unpaid invoices" });
    expect(result.mode).toBe("fallback");
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["invoice-reminders"]);
  });

  it("returns no pointers for an empty message or a bot without skills", async () => {
    const provider = createFakeEmbeddingProvider();
    const router = createSkillRouter({ provider, store: storeWith([]) });
    expect(await router.route({ botId: "bot", message: "   " })).toEqual({ pointers: [], mode: "none", reason: "empty-message" });
    expect(await router.route({ botId: "bot", message: "anything" })).toEqual({ pointers: [], mode: "none", reason: "no-skills" });
    expect(provider.embedded).toEqual([]);
  });
});
