import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { BOTS_FILE, GROUPS_FILE, JsonRegistry, persistedBots, type RegistryStore } from "./registry-store.ts";
import { flushLaterSaves } from "./save-batch.ts";
import type { BotRecord } from "./store.ts";

const bot = (id: string) => ({ id, name: id, busy: true, activity: "working", tasks: [
  { threadId: `${id}-t`, busy: true, activity: "working", turnStartedAt: 1, pinned: false },
] }) as unknown as BotRecord;
const owner = { kind: "bot", id: "a" } as const;

describe("the JSON registry: today's bots.json and groups.json behind the registry calls", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });
  afterEach(() => flushLaterSaves());

  it("never saves live state, and a missing file throws instead of reading as no bots", () => {
    expect(persistedBots([bot("a")])).toEqual([{ id: "a", name: "a", tasks: [{ threadId: "a-t" }] }]);
    const registry = new JsonRegistry();
    expect(() => registry.loadBots()).toThrow();
    expect(() => registry.loadGroups()).toThrow();
  });

  it("throws on valid JSON that is not a list of records, the same as on corrupt JSON", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new JsonRegistry();
      for (const text of ["{}", "null", "\"x\"", "42", "[null]", "[42]", "[{}]", "[{\"id\":\"\"}]", "[{\"id\":42}]", "[{\"id\":\"a\"},{}]"]) {
        writeFileSync(BOTS_FILE, text);
        expect(() => registry.loadBots(), text).toThrow(/bots\.json does not hold a list of records/);
        writeFileSync(GROUPS_FILE, text);
        expect(() => registry.loadGroups(), text).toThrow(/groups\.json does not hold a list of records/);
      }
      writeFileSync(BOTS_FILE, "[]");
      expect(registry.loadBots()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses to overwrite a roster file it could not read, until the file reads again", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new JsonRegistry();
      writeFileSync(BOTS_FILE, "{not json");
      expect(() => registry.loadBots()).toThrow();
      expect(registry.rosterAuthoritative("bots")).toBe(false);
      expect(() => registry.writeBots([bot("a")], true)).toThrow(/bots\.json could not be read at startup, so it will not be overwritten/);
      expect(readFileSync(BOTS_FILE, "utf8")).toBe("{not json");
      writeFileSync(GROUPS_FILE, "[{}]");
      expect(() => registry.loadGroups()).toThrow(/groups\.json does not hold a list of records/);
      expect(registry.rosterAuthoritative("groups")).toBe(false);
      expect(() => registry.writeGroups([])).toThrow(/groups\.json could not be read at startup, so it will not be overwritten/);
      expect(readFileSync(GROUPS_FILE, "utf8")).toBe("[{}]");
      // Repaired and read again: the latch clears and saves go through.
      writeFileSync(BOTS_FILE, "[]");
      expect(registry.loadBots()).toEqual([]);
      expect(registry.rosterAuthoritative("bots")).toBe(true);
      registry.writeBots([bot("a")], true);
      expect(new JsonRegistry().loadBots()).toEqual(persistedBots([bot("a")]));
      // A missing file is a new place, not unreadable: it stays writable.
      rmSync(GROUPS_FILE);
      expect(() => registry.loadGroups()).toThrow();
      expect(registry.rosterAuthoritative("groups")).toBe(true);
      registry.writeGroups([]);
      expect(readFileSync(GROUPS_FILE, "utf8")).toBe("[]");
    } finally {
      warn.mockRestore();
    }
  });

  it("writes the whole file owner-only, skips an unchanged one, and reads back what it wrote", () => {
    const registry = new JsonRegistry();
    registry.writeBots([bot("a")], true);
    const first = statSync(BOTS_FILE);
    if (process.platform !== "win32") expect(first.mode & 0o777).toBe(0o600);
    registry.writeBots([bot("a")], true);
    expect(statSync(BOTS_FILE).ino, "the same text is not written again").toBe(first.ino);
    expect(new JsonRegistry().loadBots()).toEqual(persistedBots([bot("a")]));
  });

  it("writes a thread change at once, at the end of the running batch, or a bounded moment later", () => {
    const registry = new JsonRegistry();
    const write = vi.fn();
    registry.upsertThread(owner, "a-t", "now", write);
    expect(write).toHaveBeenCalledTimes(1);
    registry.batch(() => {
      registry.upsertThread(owner, "a-t", "pass", write);
      registry.upsertThread(owner, undefined, "pass", write);
      expect(write).toHaveBeenCalledTimes(1);
    });
    expect(write, "one write for the pass").toHaveBeenCalledTimes(2);
    registry.upsertThread(owner, "a-t", "later", write);
    expect(write).toHaveBeenCalledTimes(2);
    flushLaterSaves();
    expect(write).toHaveBeenCalledTimes(3);
    registry.deleteOwner(owner, write);
    expect(write).toHaveBeenCalledTimes(4);
  });

  it("a whole save of the live list supersedes a write still waiting", () => {
    const registry = new JsonRegistry();
    const waiting = vi.fn();
    registry.upsertThread(owner, "a-t", "later", waiting);
    registry.writeBots([bot("a")], false);
    registry.writeBots([bot("b")], true);
    flushLaterSaves();
    expect(waiting).not.toHaveBeenCalled();
  });

  it("has no deferrable save for a room: nothing of a room may wait, and no room save would supersede it", () => {
    const roomLater = (registry: RegistryStore) =>
      // @ts-expect-error "later" is for bots only
      registry.upsertThread({ kind: "group", id: "g" }, undefined, "later", () => {});
    expect(roomLater).toBeTypeOf("function"); // never called: the check is the typecheck's
  });
});
