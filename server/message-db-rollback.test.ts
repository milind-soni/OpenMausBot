import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { appendMessage, attachmentNameIndex, closeMessageDb, deleteThreads, insertMessage, prepared, readThread, setActiveLeaf, threadsReferencing, updateMessage, withCommandReceipt } from "./message-db.ts";
import type { Message } from "./store.ts";

const oldName = "67c336d2-ae9a-4d92-b4d9-bb5bb83df079.png";
const newName = "a62c78fb-ad71-4f8e-a3f8-941af17e3a19.png";
const innerName = "1121b3b2-975b-47fa-aef1-39cebedac454.png";
const row = (id: string, text: string): Message => ({ id, at: 1, role: "user", kind: "text", text });

beforeEach(() => {
  closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(DATA_DIR, { recursive: true });
});

describe("attachment lookup after rolled-back database work", () => {
  it("restores the index after a successful nested append is undone by its outer receipt", () => {
    appendMessage("thread", row("original", oldName));
    expect(threadsReferencing(oldName)).toEqual(["thread"]);
    expect(() => withCommandReceipt("fixture", "outer", () => {
      appendMessage("thread", row("new", newName));
      updateMessage("thread", row("original", innerName));
      expect(threadsReferencing(oldName)).toEqual([]);
      expect(threadsReferencing(newName)).toEqual(["thread"]);
      throw new Error("outer refused");
    }, 1)).toThrow("outer refused");
    expect(threadsReferencing(oldName)).toEqual(["thread"]);
    expect(threadsReferencing(newName)).toEqual([]);
    expect(threadsReferencing(innerName)).toEqual([]);
    expect(readThread("thread", "").messages).toEqual([row("original", oldName)]);
  });

  it("rebuilds after a failed savepoint and retains later writes in its committing parent", () => {
    expect(threadsReferencing(innerName)).toEqual([]);
    withCommandReceipt("fixture", "outer", () => {
      appendMessage("thread", row("kept", newName));
      expect(() => withCommandReceipt("fixture", "inner", () => {
        updateMessage("thread", row("kept", innerName));
        insertMessage("thread", row("discarded", innerName));
        throw new Error("inner refused");
      }, 2)).toThrow("inner refused");
      expect(threadsReferencing(newName)).toEqual(["thread"]);
      expect(threadsReferencing(innerName)).toEqual([]);
      appendMessage("thread", row("later", oldName));
      return "committed";
    }, 1);
    const builds = attachmentNameIndex.builds;
    expect(threadsReferencing(newName)).toEqual(["thread"]);
    expect(threadsReferencing(oldName)).toEqual(["thread"]);
    expect(threadsReferencing(innerName)).toEqual([]);
    expect(attachmentNameIndex.builds).toBe(builds);
    expect(readThread("thread", "").messages.map(message => message.id)).toEqual(["kept", "later"]);
  });

  it("forgets an index first built while an outer transaction was uncommitted", () => {
    expect(() => withCommandReceipt("fixture", "cold", () => {
      appendMessage("thread", row("uncommitted", newName));
      expect(threadsReferencing(newName)).toEqual(["thread"]);
      throw new Error("cold rollback");
    }, 1)).toThrow("cold rollback");
    expect(threadsReferencing(newName)).toEqual([]);
  });

  it("restores indexed updates when a durable deletion transaction refuses its commit", () => {
    insertMessage("kept", row("original", oldName));
    insertMessage("deleted", row("other", oldName));
    expect(threadsReferencing(newName)).toEqual([]);
    expect(() => deleteThreads(["deleted"], () => {
      updateMessage("kept", row("original", newName));
      throw new Error("deletion refused");
    })).toThrow("deletion refused");
    expect(threadsReferencing(newName)).toEqual([]);
    expect(threadsReferencing(oldName).sort()).toEqual(["deleted", "kept"]);
  });

  it("forgets a legacy import when its leaf update fails", () => {
    setActiveLeaf("legacy", null);
    expect(threadsReferencing(newName)).toEqual([]);
    const file = join(DATA_DIR, "legacy.json");
    writeFileSync(file, JSON.stringify({ messages: [row("imported", newName)], activeLeafId: "imported" }));
    prepared("CREATE TRIGGER reject_legacy BEFORE UPDATE ON thread_state BEGIN SELECT RAISE(ABORT, 'legacy refused'); END").run();
    expect(() => readThread("legacy", file)).toThrow("legacy refused");
    expect(threadsReferencing(newName)).toEqual([]);
  });
});
