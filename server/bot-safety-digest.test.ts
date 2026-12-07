import { describe, expect, it } from "vitest";

import { BOT_SAFETY_FIELDS, botSafetyDigest, THREAD_SAFETY_FIELDS } from "./bot-safety-digest.ts";
import type { BotRecord } from "./store.ts";

/** The reference digest: every listed field, each value as JSON. The fast digest must move exactly when this one does. */
function referenceDigest(bot: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of BOT_SAFETY_FIELDS) if (bot[key] !== undefined) parts.push(key, JSON.stringify(bot[key]) ?? "");
  for (const task of (bot.tasks as Record<string, unknown>[] | undefined) ?? []) {
    let named = false;
    for (const key of THREAD_SAFETY_FIELDS) {
      if (task[key] === undefined) continue;
      if (!named) parts.push(`#${String(task.threadId)}`);
      named = true;
      parts.push(key, JSON.stringify(task[key]) ?? "");
    }
  }
  return parts.join("\u0000");
}

const digest = (bot: Record<string, unknown>) => botSafetyDigest(bot as unknown as BotRecord);

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Values JSON can hold, chosen to look alike once encoded: separators, quotes, type tags, NUL, key order. */
const CONFUSABLE: unknown[] = [
  undefined, null, true, false, 0, -0, 1, -1, 1.5, 1e21, 2 ** 53,
  "", "a", "b", "a,b", "a,", ",", "null", "true", "t", "f", "n1", "1", "s1:a", "s1:a,", "a1:s1:a,", "j{}", "\u0000",
  "a\u0000cwd\u0000s1:b", "\"quoted\"", "'single'", "\\", "ü日本🙂", "\ud800", "approvalMode", "#t1",
  [], [""], ["a"], ["a", "b"], ["a,b"], ["a", "b,"], ["a,", "b"], ["s1:a,"], [null], [1], ["1"], [1, "1"], [true], ["t"],
  [["a"]], [["a", "b"]], [{}], [{ a: 1, b: 2 }], [{ b: 2, a: 1 }], ["\u0000"],
  {}, { a: 1 }, { a: "1" }, { a: 1, b: 2 }, { b: 2, a: 1 }, { a: { b: [1, "x"] } }, { "": null }, { a: [] }, { a: {} },
];

/** Values JSON cannot hold, where the reference digest folds distinct values together and the fast one need not. */
const LOSSY: unknown[] = [NaN, Infinity, -Infinity, [undefined], [NaN], Object.assign([], { 1: "a" }), [() => 1], () => 1, Object("x"), new Date(0)];

const THREAD_IDS = ["t1", "t2", "t1,", "#t1", "\"t\"", "ü", ""];

function generator(rand: () => number, pool: unknown[], jsonOnly: boolean) {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const value = (depth = 0): unknown => {
    const roll = rand();
    if (roll < 0.8 || depth > 2) return structuredCloneLoose(pick(pool));
    if (roll < 0.9) return Array.from({ length: Math.floor(rand() * 3) }, () => value(depth + 1) ?? (jsonOnly ? null : undefined));
    return shuffled(Array.from({ length: Math.floor(rand() * 3) }, () => [pick(["a", "b", "c,d", "\"", ""]), value(depth + 1)] as const));
  };
  const shuffled = (entries: (readonly [string, unknown])[]) => {
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [entries[i], entries[j]] = [entries[j]!, entries[i]!];
    }
    return Object.fromEntries(entries);
  };
  const record = (fields: readonly string[], extra: Record<string, unknown>) => {
    const entries: (readonly [string, unknown])[] = Object.entries(extra);
    const count = Math.floor(rand() * 3);
    for (let i = 0; i < count; i++) entries.push([pick(fields), value()]);
    if (rand() < 0.3) entries.push([pick(["title", "unknownKey", "resumeCursors"]), value()]);
    return shuffled(entries);
  };
  const bot = (): Record<string, unknown> => {
    const tasks = rand() < 0.2 ? undefined : Array.from({ length: Math.floor(rand() * 3) }, () => record(THREAD_SAFETY_FIELDS, { threadId: pick(THREAD_IDS) }));
    return record(BOT_SAFETY_FIELDS, { id: "bot", ...(tasks ? { tasks } : {}) });
  };
  return { bot, value, pick };
}

function structuredCloneLoose(value: unknown): unknown {
  if (typeof value === "function" || (typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) return value;
  if (Array.isArray(value)) return value.map(structuredCloneLoose);
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, structuredCloneLoose(v)])) : value;
}

/** Variants of `bot` that move one safety value, the same value to another field or thread, or between bot and thread. */
function variants(bot: Record<string, unknown>, gen: ReturnType<typeof generator>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const copy = () => structuredCloneLoose(bot) as Record<string, unknown>;
  const tasks = (b: Record<string, unknown>) => (b.tasks as Record<string, unknown>[] | undefined) ?? [];
  for (let i = 0; i < 6; i++) {
    const next = copy(), list = tasks(next), roll = i;
    if (roll === 0) next[gen.pick(BOT_SAFETY_FIELDS)] = gen.value();
    else if (roll === 1 && list.length) gen.pick(list)[gen.pick(THREAD_SAFETY_FIELDS)] = gen.value();
    else if (roll === 2 && list.length) {
      const task = gen.pick(list), from = gen.pick(THREAD_SAFETY_FIELDS), to = gen.pick(THREAD_SAFETY_FIELDS);
      task[to] = task[from];
      delete task[from];
    } else if (roll === 3 && list.length) {
      const task = gen.pick(list), field = gen.pick(["approvalMode", "autoApprove", "alwaysAllow", "cwd"] as const);
      next[field] = task[field];
      delete task[field];
    } else if (roll === 4 && list.length > 1) list.reverse();
    else if (roll === 5 && list.length) gen.pick(list).threadId = gen.pick(THREAD_IDS);
    out.push(next);
  }
  return out;
}

function partition(pool: unknown[], seed: number, bases: number, jsonOnly: boolean) {
  const gen = generator(random(seed), pool, jsonOnly);
  const newByRef = new Map<string, string>(), refByNew = new Map<string, string>();
  const refSplits: [string, string][] = [], newSplits: [Record<string, unknown>, Record<string, unknown>][] = [];
  const firstByNew = new Map<string, Record<string, unknown>>(), firstByRef = new Map<string, Record<string, unknown>>();
  let count = 0;
  for (let i = 0; i < bases; i++) {
    const base = gen.bot();
    for (const bot of [base, ...variants(base, gen)]) {
      count += 1;
      const ref = referenceDigest(bot), fast = digest(bot);
      const seenFast = newByRef.get(ref), seenRef = refByNew.get(fast);
      if (seenRef === undefined) { refByNew.set(fast, ref); firstByNew.set(fast, bot); } else if (seenRef !== ref) refSplits.push([seenRef, ref]);
      if (seenFast === undefined) { newByRef.set(ref, fast); firstByRef.set(ref, bot); } else if (seenFast !== fast && newSplits.length < 5) newSplits.push([firstByRef.get(ref)!, bot]);
    }
  }
  return { count, distinctReference: newByRef.size, distinctFast: refByNew.size, refSplits, newSplits };
}

const BASES = 4_000; // 28,000 bots each run, every pair among them compared

describe("botSafetyDigest", () => {
  it("names every listed field: setting or changing any one moves the digest, on a thread with no other safety field too", () => {
    for (const key of BOT_SAFETY_FIELDS) {
      const before = { id: "b", tasks: [] }, after = { ...before, [key]: "x" }, changed = { ...before, [key]: "y" };
      expect(digest(after), `bot.${key}`).not.toBe(digest(before));
      expect(digest(changed), `bot.${key}`).not.toBe(digest(after));
    }
    for (const key of THREAD_SAFETY_FIELDS) {
      const before = { id: "b", tasks: [{ threadId: "t" }] };
      const after = { id: "b", tasks: [{ threadId: "t", [key]: "x" }] }, changed = { id: "b", tasks: [{ threadId: "t", [key]: "y" }] };
      expect(digest(after), `task.${key}`).not.toBe(digest(before));
      expect(digest(changed), `task.${key}`).not.toBe(digest(after));
    }
  });

  it("moves exactly when the reference digest moves, over JSON values chosen to collide", () => {
    const result = partition(CONFUSABLE, 0x5afe, BASES, true);
    expect(result.count).toBe(BASES * 7);
    expect(result.distinctReference, "the generator must produce equal digests, or the check proves nothing").toBeLessThan(result.count * 0.9);
    expect(result.refSplits, "two bots the reference digest tells apart got the same fast digest").toEqual([]);
    expect(result.newSplits, "two bots the reference digest holds equal got different fast digests").toEqual([]);
    expect(result.distinctFast).toBe(result.distinctReference);
  });

  it("never misses a change the reference digest sees, also for values JSON cannot hold", () => {
    const result = partition([...CONFUSABLE, ...LOSSY], 0x10551, BASES, false);
    expect(result.refSplits, "two bots the reference digest tells apart got the same fast digest").toEqual([]);
    expect(result.distinctFast).toBeGreaterThanOrEqual(result.distinctReference);
  });

  it("tells an array of strings from the same strings joined, and nested values apart", () => {
    const pairs: [unknown, unknown][] = [
      [["a", "b"], "a,b"], [["a", "b"], ["a,b"]], [["a,", "b"], ["a", ",b"]], [{ a: ["b"] }, { a: "b" }], [[["a"]], ["a"]],
      ["1", 1], ["true", true], ["null", null], [[], {}], [[""], []], [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    ];
    for (const [a, b] of pairs) {
      for (const key of ["alwaysAllow", "cwd"] as const) {
        expect(digest({ id: "b", [key]: a }), JSON.stringify([a, b])).not.toBe(digest({ id: "b", [key]: b }));
        expect(digest({ id: "b", tasks: [{ threadId: "t", [key]: a }] })).not.toBe(digest({ id: "b", tasks: [{ threadId: "t", [key]: b }] }));
      }
    }
  });

  it("encodes every small string and array of strings over separator characters differently", () => {
    const strings = (alphabet: string[], max: number) => {
      const out = [""];
      for (let length = 1, last = [""]; length <= max; length++) out.push(...(last = last.flatMap((prefix) => alphabet.map((c) => prefix + c))));
      return out;
    };
    const words = [...new Set([...strings(["a", ",", "s"], 4), ...strings(["a", "\u0000", ":", "1", "s"], 3)])];
    const values: unknown[] = [...words, ...words.map((word) => [word]), ...words.flatMap((first) => words.slice(0, 160).map((second) => [first, second]))];
    for (const where of ["bot", "thread"] as const) {
      const seen = new Map<string, string>();
      for (const value of values) {
        const bot = where === "bot" ? { id: "b", alwaysAllow: value } : { id: "b", tasks: [{ threadId: "t", alwaysAllow: value }] };
        const fast = digest(bot), ref = referenceDigest(bot), before = seen.get(fast);
        if (before !== undefined) expect(before, `${where}: ${JSON.stringify(value)} encodes like another value`).toBe(ref);
        seen.set(fast, ref);
      }
      expect(seen.size).toBe(values.length);
    }
  });

  it("never lets a value pose as a later field or thread", () => {
    const tail = (bot: Record<string, unknown>) => `a${digest(bot)}`;
    const values: unknown[] = ["b", ["b"], true, 1, null, { b: 1 }];
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [];
    for (const value of values) {
      BOT_SAFETY_FIELDS.forEach((first, index) => {
        for (const later of BOT_SAFETY_FIELDS.slice(index + 1)) cases.push([{ id: "b", [first]: tail({ id: "b", [later]: value }) }, { id: "b", [first]: "a", [later]: value }]);
        for (const field of THREAD_SAFETY_FIELDS) {
          const thread = { threadId: "t1", [field]: value };
          cases.push([{ id: "b", [first]: tail({ id: "b", tasks: [thread] }) }, { id: "b", [first]: "a", tasks: [thread] }]);
          cases.push([{ id: "b", alwaysAllow: [tail({ id: "b", tasks: [thread] })] }, { id: "b", alwaysAllow: ["a"], tasks: [thread] }]);
        }
      });
      THREAD_SAFETY_FIELDS.forEach((first, index) => {
        for (const later of THREAD_SAFETY_FIELDS.slice(index + 1)) {
          cases.push([{ id: "b", tasks: [{ threadId: "t1", [first]: `a${digest({ id: "b", tasks: [{ threadId: "x", [later]: value }] }).slice("\u0000#x".length)}` }] },
            { id: "b", tasks: [{ threadId: "t1", [first]: "a", [later]: value }] }]);
          cases.push([{ id: "b", tasks: [{ threadId: "t1", [first]: tail({ id: "b", tasks: [{ threadId: "t2", [later]: value }] }) }] },
            { id: "b", tasks: [{ threadId: "t1", [first]: "a" }, { threadId: "t2", [later]: value }] }]);
        }
      });
    }
    for (const [posing, real] of cases) {
      expect(referenceDigest(posing)).not.toBe(referenceDigest(real));
      expect(digest(posing), JSON.stringify(posing)).not.toBe(digest(real));
    }
  });
});
