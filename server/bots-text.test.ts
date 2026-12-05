import { describe, expect, it } from "vitest";

import { fileText, foldIdentity, foldIdentitySliced, ownerText, RegistryText, scanFileTexts, serializeOwner, serializeOwnerSliced, textsOfFile, type Sliced } from "./bots-text.ts";

function run<T>(work: Sliced<T>): T {
  for (;;) { const step = work.next(); if (step.done) return step.value; }
}
import { BOT_PERSISTENCE, persistedBot, persistedBots, persistedGroups, persistedTask, ROOM_PERSISTENCE } from "./registry-store.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

const bot = (fields: Record<string, unknown>) => ({ id: "b", name: "Bot", threadId: "t1", busy: true, activity: "working", ...fields }) as unknown as BotRecord;
const room = (fields: Record<string, unknown>) => ({ id: "g", name: "Room", busyBotId: "b", turnStartedAt: 3, ...fields }) as unknown as GroupRecord;

const BOTS: Record<string, BotRecord> = {
  "threads after other fields": bot({ tasks: [{ threadId: "t1", title: "One", busy: true, turnStartedAt: 5, pinned: false }, { threadId: "t2", title: "Two   \"quoted\" ✓", pinned: true }], soul: "after" }),
  "threads first": { tasks: [{ threadId: "t1", title: "First" }], ...bot({}) } as BotRecord,
  "no tasks key": bot({}),
  "tasks undefined": bot({ tasks: undefined }),
  "tasks null": bot({ tasks: null }),
  "no threads": bot({ tasks: [] }),
  "fields that serialize to nothing or through toJSON": bot({ tasks: [{ threadId: "t1", note: undefined, run: () => 1 }, { threadId: "t3", at: new Date(0) }] }),
  "a field that looks like the stand-in": bot({ soul: "\u0000tasks:", tasks: [{ threadId: "t1" }] }),
  // eslint-disable-next-line no-sparse-arrays
  "a hole in the list": bot({ tasks: [{ threadId: "t1" }, , { threadId: "t3" }] }),
};
const ROOMS: Record<string, GroupRecord> = {
  "a room with threads": room({ tasks: [{ threadId: "r1", title: "R", pinned: false }, { threadId: "r2", pinned: true }], memberIds: ["b"] }),
  "a direct chat (no tasks)": room({ dm: true, unread: true }),
  "tasks null is kept as null": room({ tasks: null }),
  "an empty list": room({ tasks: [] }),
};

describe("bots.json and groups.json built from one text per thread", () => {
  for (const [shape, record] of Object.entries(BOTS)) {
    it(`a bot is JSON.stringify of the persisted bot, byte for byte: ${shape}`, () => {
      const owner = serializeOwner(record, BOT_PERSISTENCE);
      expect(ownerText(owner)).toBe(JSON.stringify(persistedBot(record)));
      if (owner.tasks) expect(owner.tasks).toEqual(Array.from(record.tasks!, (task, i) => i in record.tasks! ? JSON.stringify(persistedTask(task!)) ?? "null" : "null"));
      if (owner.split) expect(ownerText(owner)).toContain(`[${owner.tasks!.join(",")}]`);
    });
  }
  for (const [shape, record] of Object.entries(ROOMS)) {
    it(`a room is what groups.json held, byte for byte: ${shape}`, () => {
      expect(ownerText(serializeOwner(record, ROOM_PERSISTENCE))).toBe(JSON.stringify(persistedGroups([record])[0]));
    });
  }

  it("a whole file is the list's JSON, and reading it back gives the same texts and identity", () => {
    // A hole reads back as null, which no save of today's accepts either; toJSON and functions do not read back.
    const bots = Object.entries(BOTS).filter(([shape]) => !shape.includes("hole") && !shape.includes("toJSON")).map(([, record]) => record);
    const owners = bots.map((record) => serializeOwner(record, BOT_PERSISTENCE));
    const text = fileText(owners);
    expect(text).toBe(JSON.stringify(persistedBots(bots)));
    const again = textsOfFile(text, BOT_PERSISTENCE);
    expect(again.map(ownerText)).toEqual(owners.map(ownerText));
    expect(foldIdentity(again)).toBe(foldIdentity(owners));
    expect(foldIdentity(textsOfFile(text.replace("Bot", "Bot2"), BOT_PERSISTENCE)), "another text, another identity").not.toBe(foldIdentity(owners));
  });

  it("a narrowed text serializes only the named threads of a named bot, and the identity follows the bytes", () => {
    const tasks = Array.from({ length: 50 }, (_, t) => ({ threadId: `t${t}`, title: `Thread ${t}` }));
    const bots = [bot({ id: "a", tasks }), bot({ id: "b", tasks: [{ threadId: "x", title: "X" }] })];
    const text = new RegistryText(BOT_PERSISTENCE);
    const first = text.build(bots, false);
    first.commit();
    const stringify = JSON.stringify;
    let calls = 0;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => { calls++; return stringify(...args); }) as typeof JSON.stringify;
    let second: ReturnType<typeof text.build>;
    try {
      tasks[7]!.title = "Renamed";
      text.name("a", "t7");
      second = text.build(bots, text.canNarrow(bots));
    } finally {
      JSON.stringify = stringify;
    }
    expect(calls, "one thread and the bot's record").toBe(2);
    expect(second.text).toBe(JSON.stringify(persistedBots(bots)));
    expect(second.texts[1], "an unnamed bot is the same text").toBe(first.texts[1]);
    expect(second.texts[0]!.tasks![8], "an unnamed thread keeps its string").toBe(first.texts[0]!.tasks![8]);
    expect(foldIdentity(second.texts)).toBe(foldIdentity(textsOfFile(second.text, BOT_PERSISTENCE)));
    second.commit();
    expect(text.isNamed("a")).toBe(false);
  });

  it("an unnamed in-place change is left out of a narrowed text (the check in registry-store.ts catches it)", () => {
    const tasks = [{ threadId: "t1", title: "A" }, { threadId: "t2", title: "B" }];
    const bots = [bot({ id: "a", tasks })];
    const text = new RegistryText(BOT_PERSISTENCE);
    text.build(bots, false).commit();
    tasks[1]!.title = "changed, never named";
    text.name("a", "t1");
    expect(text.build(bots, true).text).not.toBe(JSON.stringify(persistedBots(bots)));
    text.name("a");
    expect(text.build(bots, true).text, "naming the whole bot serializes every thread").toBe(JSON.stringify(persistedBots(bots)));
  });

  it("a moved safety field serializes the whole bot, even when no save named it", () => {
    const tasks = [{ threadId: "t1", title: "A" }, { threadId: "t2", title: "B" }] as Record<string, unknown>[];
    const bots = [bot({ id: "a", tasks })];
    const text = new RegistryText(BOT_PERSISTENCE, (owner: BotRecord) => JSON.stringify(owner.tasks!.map((task) => task.approvalMode ?? null)));
    text.build(bots, false).commit();
    tasks[1]!.approvalMode = "ask";
    expect(text.build(bots, true).text).toBe(JSON.stringify(persistedBots(bots)));
  });

  it("with dedupe on, a thread serialized again with the same text keeps the old string and its hash", () => {
    const tasks = [{ threadId: "t1", title: "A" }, { threadId: "t2", title: "B" }];
    const bots = [bot({ id: "a", tasks })];
    const text = new RegistryText(BOT_PERSISTENCE);
    text.dedupe = true;
    const first = text.build(bots, false);
    foldIdentity(first.texts);
    first.commit();
    tasks[0]!.title = "A2";
    const second = text.build(bots, false);
    expect(second.texts[0]!.tasks![1]).toBe(first.texts[0]!.tasks![1]);
    expect(second.texts[0]!.hashes![1]).toBe(first.texts[0]!.hashes![1]);
    expect(second.texts[0]!.hashes![0]).toBeUndefined();
    expect(foldIdentity(second.texts)).toBe(foldIdentity(textsOfFile(second.text, BOT_PERSISTENCE)));
  });

  it("the sliced scan of a file gives the texts and identity of parsing it whole, and the sliced serialization the same as at once", () => {
    const bots = Object.entries(BOTS).filter(([shape]) => !shape.includes("hole") && !shape.includes("toJSON")).map(([, record]) => record);
    const many = bot({ id: "many", tasks: Array.from({ length: 1500 }, (_, t) => ({ threadId: `t${t}`, title: `Thread "${t}" \\ ✓`, nested: { threadId: "not this one", list: [1, { a: "]" }] } })) });
    for (const [list, persistence] of [[[...bots, many], BOT_PERSISTENCE], [Object.values(ROOMS), ROOM_PERSISTENCE]] as const) {
      const text = fileText((list as never[]).map((record) => serializeOwner(record, persistence as never)));
      const whole = textsOfFile(text, persistence as never), scanned = run(scanFileTexts(text));
      expect(scanned.map((owner) => [owner.id, owner.ids, owner.tasks, ownerText(owner)])).toEqual(whole.map((owner) => [owner.id, owner.ids, owner.tasks, ownerText(owner)]));
      expect(run(foldIdentitySliced(scanned))).toBe(foldIdentity(whole));
    }
    expect(run(scanFileTexts("[]"))).toEqual([]);
    expect(() => run(scanFileTexts("{}"))).toThrow();
    const sliced = run(serializeOwnerSliced(many, BOT_PERSISTENCE));
    expect(ownerText(sliced)).toBe(ownerText(serializeOwner(many, BOT_PERSISTENCE)));
  });
});
