import { describe, expect, it } from "vitest";
import { compactBudget } from "../context-budget.ts";
import type { BotRecord, Message } from "../store.ts";
import { claudeCompactionDisabled, createConversationCompaction, foldBackstop, foldDue, foldThrashing, type ConversationCompactionDeps } from "./conversation-compaction.ts";

describe("foldBackstop", () => {
  it("sits above where each engine compacts by itself and below its limit", () => {
    // Claude Code with --autocompact 200000 compacts near 167k; with its own window on a 1M model, near 967k.
    expect(foldBackstop(200_000, 200_000)).toBe(190_000);
    expect(foldBackstop(1_000_000, 200_000)).toBe(190_000);
    expect(foldBackstop(1_000_000)).toBe(990_000);
    expect(foldBackstop(200_000, 100_000)).toBe(95_000);
    // Codex compacts at 90% of the window it reports.
    expect(foldBackstop(272_000)).toBeGreaterThan(272_000 * 0.9);
    expect(foldBackstop(272_000)).toBeLessThan(272_000);
    expect(foldBackstop(8_000)).toBe(7_600);
  });
});

describe("foldDue", () => {
  const claude = { engineCompacts: true, estimatedBytes: 0, window: 200_000, nativeCompactAt: 200_000 };

  it("leaves a self-compacting engine's session alone below the backstop, where the fold used to run first", () => {
    expect(compactBudget(200_000, undefined, 200_000)).toBe(160_000);
    for (const contextTokens of [160_000, 164_274, 170_000, 189_999]) expect(foldDue({ ...claude, contextTokens })).toBe(false);
  });

  it("folds a session its engine left uncompacted", () => {
    expect(foldDue({ ...claude, contextTokens: 190_000 })).toBe(true);
    expect(foldDue({ engineCompacts: true, estimatedBytes: 0, window: 1_000_000, contextTokens: 989_999 })).toBe(false);
    expect(foldDue({ engineCompacts: true, estimatedBytes: 0, window: 1_000_000, contextTokens: 990_000 })).toBe(true);
  });

  it("never folds a self-compacting engine's session on a transcript estimate, which is not what its session holds", () => {
    expect(foldDue({ ...claude, estimatedBytes: 4_000_000 })).toBe(false);
    expect(foldDue({ ...claude, estimatedBytes: 4_000_000, idleFraction: 0.85 })).toBe(false);
  });

  it("keeps the fold where it was for an engine that does not compact itself", () => {
    const fed = { engineCompacts: false, estimatedBytes: 0, window: 200_000 };
    expect(foldDue({ ...fed, contextTokens: 159_999 })).toBe(false);
    expect(foldDue({ ...fed, contextTokens: 160_000 })).toBe(true);
    expect(foldDue({ ...fed, estimatedBytes: 640_000 })).toBe(true);
    expect(foldDue({ ...fed, contextTokens: 136_000, idleFraction: 0.85 })).toBe(true);
    expect(foldDue({ ...fed, contextTokens: 135_999, idleFraction: 0.85 })).toBe(false);
  });

  it("keeps the fold where it was for Claude Code with its own compaction switched off", () => {
    expect(foldDue({ engineCompacts: false, estimatedBytes: 0, window: 200_000, nativeCompactAt: 200_000, contextTokens: 160_000 })).toBe(true);
  });

  it("honours a compactAt the person set, for every engine", () => {
    expect(foldDue({ ...claude, configuredCompactAt: 0.5, contextTokens: 99_999 })).toBe(false);
    expect(foldDue({ ...claude, configuredCompactAt: 0.5, contextTokens: 100_000 })).toBe(true);
    expect(foldDue({ ...claude, configuredCompactAt: 120_000, contextTokens: 120_000 })).toBe(true);
    // Still never past the engine's own point.
    expect(foldDue({ ...claude, configuredCompactAt: 0.99, contextTokens: 180_000 })).toBe(true);
  });
});

describe("foldThrashing", () => {
  it("sees a context that came back to where its fold measured it, but not one the fold shrank", () => {
    expect(foldThrashing(200_000, 185_000)).toBe(true);
    expect(foldThrashing(200_000, 179_999)).toBe(false);
    expect(foldThrashing(200_000, 100_000)).toBe(false);
    expect(foldThrashing(undefined, 185_000)).toBe(false);
    expect(foldThrashing(200_000, undefined)).toBe(false);
  });
});

describe("claudeCompactionDisabled", () => {
  it("reads Claude Code's own switches", () => {
    expect(claudeCompactionDisabled({})).toBe(false);
    expect(claudeCompactionDisabled({ DISABLE_AUTO_COMPACT: "1" })).toBe(true);
    expect(claudeCompactionDisabled({ DISABLE_COMPACT: "true" })).toBe(true);
    expect(claudeCompactionDisabled({ DISABLE_AUTO_COMPACT: "0", DISABLE_COMPACT: "" })).toBe(false);
  });
});

describe("compactConversation", () => {
  const bot = { id: "bot" } as BotRecord;
  const thread = "thread";
  function setup(options: { tokens: number; nativeCompaction?: boolean; engineCompactionOn?: boolean; engineCompact?: boolean | "stale"; compactAt?: number;
    generateText?: ConversationCompactionDeps["generateText"]; claimIsCurrent?: () => boolean; resumes?: boolean; applied?: string; record?: { by?: string; tokensBefore?: number } }) {
    const messages: Message[] = ["one", "two", "three", "four"].flatMap((word, index) => [
      { id: `u${index}`, role: "user", kind: "text", text: `ask ${word}`, at: index * 2 } as Message,
      { id: `b${index}`, role: "bot", kind: "text", text: `answer ${word}`, at: index * 2 + 1 } as Message,
    ]);
    const asked: string[] = [];
    const checks: Array<{ model: string; compactAtSet: boolean; resumes: boolean; current: boolean; selection: { instanceId: string; model: string | null } | undefined }> = [];
    const summarizing: boolean[] = [];
    const patches: Array<Record<string, unknown>> = [];
    const deps: ConversationCompactionDeps = {
      store: {
        taskByThread: () => ({ lastContextModel: "engine:model", usage: { context: { tokens: options.tokens, window: 200_000 } }, resumeCursors: {}, appliedCompactionId: options.applied }) as never,
        activePath: () => messages,
        patchTask: (_botId: string, _threadId: string, patch: Record<string, unknown>) => { patches.push(patch); return undefined as never; },
        appendMessage: (_threadId: string, message: Partial<Message>) => { const made = { id: `m${messages.length}`, ...message } as Message; messages.push(made); return made; },
      } as never,
      context: () => (options.compactAt === undefined ? undefined : { compactAt: options.compactAt }),
      directContext: (_bot, _thread, all) => all.filter((m) => m.kind === "text").map((m) => ({ id: m.id, role: m.role === "user" ? "user" as const : "assistant" as const, text: m.text ?? "" })),
      latestCompaction: () => (options.applied ? { id: options.applied, summary: "", ...options.record } : undefined) as never,
      nativeCompactTokens: () => 200_000,
      engineCompactionOn: () => options.engineCompactionOn ?? true,
      engineCompact: async (target, _signal, check) => {
        asked.push(target.instanceId);
        checks.push({ model: check.model, compactAtSet: check.compactAtSet, resumes: check.resumes("session-1"), current: check.current(), selection: check.selectionNow() });
        return options.engineCompact === "stale" ? "stale" : options.engineCompact ? "done" : "skipped";
      },
      resumesSession: () => options.resumes ?? true,
      instance: () => undefined, confirmDelivery: () => undefined, currentSelection: () => ({ instanceId: "engine", model: "model" }),
      generateText: options.generateText ?? (() => undefined),
      claimIsCurrent: options.claimIsCurrent ?? (() => true),
      controllers: new Map(),
      cancelled: (reason) => new Error(reason),
      idleFraction: 0.85,
      summarizing: (threadId, active) => { if (threadId === thread) summarizing.push(active); },
    };
    const instance = { instanceId: "engine", driverKind: "claudeAgent", adapter: { capabilities: { nativeCompaction: options.nativeCompaction ?? true } } };
    const run = (manual: boolean) => createConversationCompaction(deps)({ bot, threadId: thread, generation: "g", instance, model: "model", excludedIds: new Set(), manual });
    const folds = () => messages.filter((m) => m.kind === "compaction");
    const notes = () => messages.filter((m) => m.kind === "activity" && m.tool?.ok === false);
    return { run, folds, notes, asked, checks, deps, summarizing, patches };
  }

  it("writes no fold before a turn at 164k on an engine that compacts itself, and one on an engine that does not", async () => {
    const own = setup({ tokens: 164_274 });
    await own.run(false);
    expect(own.folds()).toHaveLength(0);
    const fed = setup({ tokens: 164_274, nativeCompaction: false });
    await fed.run(false);
    expect(fed.folds()).toHaveLength(1);
    expect(fed.folds()[0]!.compaction).toMatchObject({ by: "harness", tokensBefore: 164_274 });
  });

  it("folds a session that reached the backstop: its engine did not compact", async () => {
    const stuck = setup({ tokens: 191_000 });
    await stuck.run(false);
    expect(stuck.folds()).toHaveLength(1);
    expect(stuck.asked).toEqual([]);
  });

  it("folds at the usual point when the engine's own compaction is switched off", async () => {
    const off = setup({ tokens: 164_274, engineCompactionOn: false });
    await off.run(false);
    expect(off.folds()).toHaveLength(1);
  });

  it("Compact now asks the engine first and writes no fold of its own when the engine did it", async () => {
    const done = setup({ tokens: 50_000, engineCompact: true });
    await done.run(true);
    expect(done.asked).toEqual(["engine"]);
    expect(done.folds()).toHaveLength(0);
    expect(done.deps.controllers.size).toBe(0);
  });

  it("Compact now falls back to the fold when the engine has no compaction to offer, and never asks an engine without one", async () => {
    const refused = setup({ tokens: 50_000, engineCompact: false });
    await refused.run(true);
    expect(refused.asked).toEqual(["engine"]);
    expect(refused.folds()).toHaveLength(1);
    expect(refused.folds()[0]!.compaction).toMatchObject({ by: "person" });
    const fed = setup({ tokens: 50_000, nativeCompaction: false, engineCompact: true });
    await fed.run(true);
    expect(fed.asked).toEqual([]);
    expect(fed.folds()).toHaveLength(1);
  });
  it("asks the engine with what its compaction is checked against, and folds nothing when the engine compacted but the conversation moved on", async () => {
    const stale = setup({ tokens: 50_000, engineCompact: "stale", resumes: false });
    await stale.run(true);
    expect(stale.asked).toEqual(["engine"]);
    expect(stale.checks).toEqual([{ model: "model", compactAtSet: false, resumes: false, current: true, selection: { instanceId: "engine", model: "model" } }]);
    expect(stale.folds()).toHaveLength(0);
    expect(stale.summarizing).toEqual([]);
    const gone = setup({ tokens: 50_000, engineCompact: "stale", claimIsCurrent: () => false });
    await gone.run(true);
    expect(gone.folds()).toHaveLength(0);
    expect(gone.checks[0]).toMatchObject({ current: false });
    const set = setup({ tokens: 50_000, compactAt: 3_000, engineCompact: "stale" });
    await set.run(true);
    expect(set.checks[0]).toMatchObject({ compactAtSet: true });
  });

  describe("the floor an applied fold leaves", () => {
    const applied = { applied: "rec" };

    it("is written for an automatic check as it always was", async () => {
      const auto = setup({ tokens: 50_000, ...applied });
      await auto.run(false);
      expect(auto.patches).toEqual([{ contextFloor: 50_000 }]);
    });

    it("is written for Compact now only once it goes on to fold, not when the engine compacted or the conversation moved on", async () => {
      for (const engineCompact of [true, "stale"] as const) {
        const engine = setup({ tokens: 50_000, engineCompact, ...applied });
        await engine.run(true);
        expect(engine.patches).toEqual([]);
      }
      const folded = setup({ tokens: 50_000, ...applied });
      await folded.run(true);
      expect(folded.patches).toEqual([{ contextFloor: 50_000 }]);
    });
  });

  it("never re-folds a harness fold whose context came straight back, and says so once", async () => {
    const thrash = setup({ tokens: 185_000, nativeCompaction: false, applied: "rec", record: { by: "harness", tokensBefore: 200_000 } });
    await thrash.run(false);
    expect(thrash.folds()).toHaveLength(0);
    expect(thrash.notes()).toHaveLength(1);
    await thrash.run(false);
    expect(thrash.folds()).toHaveLength(0);
    expect(thrash.notes()).toHaveLength(1);
  });

  it("still folds when the person asks for Compact now after a harness fold that did not shrink the context", async () => {
    const asked = setup({ tokens: 185_000, nativeCompaction: false, applied: "rec", record: { by: "harness", tokensBefore: 200_000 } });
    await asked.run(true);
    expect(asked.folds()).toHaveLength(1);
    expect(asked.notes()).toHaveLength(0);
  });

  it("still folds a conversation whose last fold was the person's, or whose context the fold shrank", async () => {
    const byPerson = setup({ tokens: 185_000, nativeCompaction: false, applied: "rec", record: { by: "person", tokensBefore: 200_000 } });
    await byPerson.run(false);
    expect(byPerson.folds()).toHaveLength(1);
    expect(byPerson.notes()).toHaveLength(0);
    const shrank = setup({ tokens: 185_000, nativeCompaction: false, applied: "rec", record: { by: "harness", tokensBefore: 300_000 } });
    await shrank.run(false);
    expect(shrank.folds()).toHaveLength(1);
    expect(shrank.notes()).toHaveLength(0);
  });

  it("says it is summarizing while a summary someone waits on is written, and clears it on every way out", async () => {
    const written = setup({ tokens: 50_000 });
    await written.run(true);
    expect(written.folds()).toHaveLength(1);
    expect(written.summarizing).toEqual([true, false]);

    const stopped = setup({ tokens: 164_274, nativeCompaction: false, claimIsCurrent: () => false });
    await expect(stopped.run(false)).rejects.toThrow("context summarization stopped");
    expect(stopped.folds()).toHaveLength(0);
    expect(stopped.summarizing).toEqual([true, false]);

    let started: () => void = () => {};
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const aborted = setup({ tokens: 50_000, nativeCompaction: false,
      generateText: () => (_prompt, options) => new Promise<string>((_resolve, reject) => {
        started();
        options?.signal?.addEventListener("abort", () => reject(options?.signal?.reason), { once: true });
      }) });
    const pending = aborted.run(true);
    await begun;
    expect(aborted.summarizing).toEqual([true]);
    aborted.deps.controllers.get(thread)!.controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(aborted.folds()).toHaveLength(0);
    expect(aborted.summarizing).toEqual([true, false]);
    expect(aborted.deps.controllers.size).toBe(0);
  });

  it("never shows the summarizing line for a session left to its engine, or for an idle summary", async () => {
    const own = setup({ tokens: 164_274 });
    await own.run(false);
    expect(own.summarizing).toEqual([]);
    const done = setup({ tokens: 50_000, engineCompact: true });
    await done.run(true);
    expect(done.summarizing).toEqual([]);
  });
});

describe("noteEngineCompaction", () => {
  const bot = { id: "bot" } as BotRecord;
  const thread = "thread";
  function setup(options: { nativeCompaction?: boolean; noCompactSession?: boolean; cursor?: string; handed?: { session: string; through: string }; lastInstance?: string } = {}) {
    const messages: Message[] = [0, 1].flatMap((index) => [
      { id: `u${index}`, role: "user", kind: "text", text: `ask ${index}`, at: index * 2 } as Message,
      { id: `b${index}`, role: "bot", kind: "text", text: `answer ${index}`, at: index * 2 + 1 } as Message,
    ]);
    const patches: Array<Record<string, unknown>> = [];
    const notices: unknown[] = [];
    const instanceId = "engine";
    const task = {
      lastInstanceId: options.lastInstance ?? instanceId,
      resumeCursors: { engine: options.cursor ?? "s1" },
      handedMessages: options.handed ? { engine: { session: options.handed.session, through: options.handed.through, ids: [] } } : undefined,
    };
    const confirmed: Array<[string, string | undefined, string]> = [];
    const deps: Pick<ConversationCompactionDeps, "store" | "directContext" | "instance" | "confirmDelivery"> = {
      confirmDelivery: (threadId, turnId, id) => { confirmed.push([threadId, turnId, id]); },
      store: {
        taskByThread: () => task as never,
        activePath: () => messages,
        patchTask: (_botId: string, _threadId: string, patch: Record<string, unknown>) => { patches.push(patch); return undefined as never; },
      } as never,
      directContext: (_bot, _thread, all) => all.filter((m) => m.kind === "text").map((m) => ({ id: m.id, role: m.role === "user" ? "user" as const : "assistant" as const, text: m.text ?? "" })),
      instance: (id) => {
        if (id !== instanceId) return undefined;
        const capabilities: { nativeCompaction?: boolean } = {};
        if (options.nativeCompaction) capabilities.nativeCompaction = true;
        const adapter: { capabilities: { nativeCompaction?: boolean }; compactSession?: () => undefined } = { capabilities };
        if (!options.noCompactSession) adapter.compactSession = () => undefined;
        return { instanceId: id, driverKind: "engine", adapter };
      },
    };
    const note = (direct = true, reported?: string) => createConversationCompaction(deps as never).noteEngineCompaction(direct ? bot : undefined, thread, "turn-1", reported, () => notices.push({}));
    return { note, patches, notices, confirmed };
  }

  it("writes the boundary of a session its engine keeps, through what it had received, beside the notice", () => {
    const engine = setup({ handed: { session: "s1", through: "b1" } });
    engine.note();
    expect(engine.patches).toEqual([{ engineCompacted: { instanceId: "engine", session: "s1", throughId: "b1" } }]);
    expect(engine.notices).toHaveLength(1);
    expect(engine.confirmed).toEqual([["thread", "turn-1", "engine"]]);
  });

  it("only notices, for an engine that folds for itself or offers no compaction of its session", () => {
    const codex = setup({ nativeCompaction: true });
    codex.note();
    const pi = setup({ noCompactSession: true });
    pi.note();
    expect(codex.patches).toEqual([]);
    expect(pi.patches).toEqual([]);
    expect(codex.confirmed).toEqual([]);
    expect(pi.confirmed).toEqual([]);
    expect(codex.notices).toHaveLength(1);
    expect(pi.notices).toHaveLength(1);
  });

  it("writes nothing when the delivery record is unusable for the session the cursor names, or says none", () => {
    const other = setup({ handed: { session: "s0", through: "b1" } });
    other.note();
    const editedAway = setup({ handed: { session: "s1", through: "edited-away" } });
    editedAway.note();
    const none = setup({});
    none.note();
    expect(other.patches).toEqual([]);
    expect(editedAway.patches).toEqual([]);
    expect(none.patches).toEqual([]);
    expect(other.notices).toHaveLength(1);
    expect(none.notices).toHaveLength(1);
  });

  it("takes the instance the event names over the one the task last ran on", () => {
    const engine = setup({ lastInstance: "moved-on", handed: { session: "s1", through: "b1" } });
    engine.note(true, "engine");
    expect(engine.patches).toEqual([{ engineCompacted: { instanceId: "engine", session: "s1", throughId: "b1" } }]);
  });

  it("writes nothing for a thread that is not a direct conversation, or an instance no longer there", () => {
    const room = setup({ handed: { session: "s1", through: "b1" } });
    room.note(false);
    const gone = setup({ lastInstance: "moved-on", handed: { session: "s1", through: "b1" } });
    gone.note();
    expect(room.patches).toEqual([]);
    expect(gone.patches).toEqual([]);
    expect(room.notices).toHaveLength(1);
    expect(gone.notices).toHaveLength(1);
  });
});

describe("compactConversation on an engine that compacts in place only when asked", () => {
  const bot = { id: "bot" } as BotRecord;
  const thread = "thread";
  /** Eight messages of `size` bytes each (the last pair `tail` bytes), on a meter-reading engine with no compaction of its own. */
  function setup(options: { size?: number; tail?: number; engineCompacted?: { instanceId: string; session: string; throughId: string }; cursor?: string;
    resumes?: boolean; coordinationResumed?: boolean; handed?: { session: string; through: string } }) {
    const size = options.size ?? 60_000, tail = options.tail ?? size;
    const messages: Message[] = [0, 1, 2, 3].flatMap((index) => [
      { id: `u${index}`, role: "user", kind: "text", text: "u".repeat(index === 3 ? tail : size), at: index * 2 } as Message,
      { id: `b${index}`, role: "bot", kind: "text", text: "b".repeat(index === 3 ? tail : size), at: index * 2 + 1 } as Message,
    ]);
    const boundaries: unknown[] = [];
    const task = { resumeCursors: { engine: options.cursor ?? "s1" }, engineCompacted: options.engineCompacted,
      handedMessages: options.handed ? { engine: { session: options.handed.session, through: options.handed.through, ids: [] } } : undefined };
    const deps: ConversationCompactionDeps = {
      store: {
        taskByThread: () => task as never,
        activePath: () => messages,
        patchTask: () => undefined as never,
        appendMessage: (_threadId: string, message: Partial<Message>) => { const made = { id: `m${messages.length}`, ...message } as Message; messages.push(made); return made; },
      } as never,
      context: () => undefined,
      directContext: (_bot, _thread, all) => all.filter((m) => m.kind === "text").map((m) => ({ id: m.id, role: m.role === "user" ? "user" as const : "assistant" as const, text: m.text ?? "" })),
      latestCompaction: () => undefined,
      nativeCompactTokens: () => undefined,
      engineCompactionOn: () => true,
      engineCompact: async (_target, _signal, check) => { boundaries.push(check.boundary?.()); return "done"; },
      resumesSession: () => options.resumes ?? true,
      instance: () => undefined, confirmDelivery: () => undefined, currentSelection: () => ({ instanceId: "engine", model: "model" }),
      generateText: () => undefined,
      claimIsCurrent: () => true,
      controllers: new Map(),
      cancelled: (reason) => new Error(reason),
      idleFraction: 0.85,
    };
    const instance = { instanceId: "engine", driverKind: "antigravityAgent", adapter: { capabilities: { contextReading: "meter" as const }, compactSession: () => undefined } };
    const run = (manual: boolean) => createConversationCompaction(deps)({ bot, threadId: thread, generation: "g", instance, model: "model", excludedIds: new Set(), manual,
      ...(options.coordinationResumed ? { coordinationResumed: true } : {}) });
    const folds = () => messages.filter((m) => m.kind === "compaction");
    return { run, folds, boundaries };
  }
  const compacted = { instanceId: "engine", session: "s1", throughId: "b2" };

  it("Compact now asks it, handing over the last message its session received in order, and nothing when no record says", async () => {
    const asked = setup({ handed: { session: "s1", through: "b3" } });
    await asked.run(true);
    expect(asked.boundaries).toEqual([{ instanceId: "engine", session: "s1", throughId: "b3" }]);
    expect(asked.folds()).toHaveLength(0);
    const unknown = setup({ handed: { session: "s0", through: "b3" } });
    await unknown.run(true);
    expect(unknown.boundaries).toEqual([undefined]);
  });

  it("times the fold by the history after the point its session was compacted, while the next turn carries on that session", async () => {
    const over = setup({});
    await over.run(false);
    expect(over.folds()).toHaveLength(1);
    const kept = setup({ engineCompacted: compacted });
    await kept.run(false);
    expect(kept.folds()).toHaveLength(0);
  });

  it("folds the whole history once what came after the compaction outgrows the budget", async () => {
    const grown = setup({ size: 10_000, tail: 230_000, engineCompacted: compacted });
    await grown.run(false);
    expect(grown.folds()).toHaveLength(1);
    expect(grown.folds()[0]!.compaction).toMatchObject({ tokensBefore: Math.ceil((6 * 10_000 + 2 * 230_000) / 4) });
  });

  it("times the fold by the whole history when the next turn would not carry on the compacted session", async () => {
    for (const away of [{ cursor: "s2" }, { resumes: false }, { coordinationResumed: true }, { engineCompacted: { ...compacted, instanceId: "other" } }]) {
      const moved = setup({ engineCompacted: compacted, ...away });
      await moved.run(false);
      expect(moved.folds()).toHaveLength(1);
    }
  });
});
