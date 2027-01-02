import { afterEach, describe, expect, it, vi } from "vitest";

import { attachmentNamesOf } from "./cloud-send-rows.ts";
import { DATA_DIR } from "./config.ts";
import { appendMessage, closeMessageDb, deleteThreads, prepared } from "./message-db.ts";
import type { Message } from "./store.ts";

const createdThreads: string[] = [];

function track(threadId: string): string {
  createdThreads.push(threadId);
  return threadId;
}

afterEach(() => {
  vi.restoreAllMocks();
  if (createdThreads.length) deleteThreads(createdThreads.splice(0));
  closeMessageDb();
});

describe("attachmentNamesOf", () => {
  it("returns empty without querying when no threads are requested", async () => {
    expect(await attachmentNamesOf(new Set(), DATA_DIR)).toEqual(new Set());
  });

  it("collects top-level and inline attachments without parsing noisy tool-output or plain rows", async () => {
    const wanted = track("att-filter-wanted");
    const ignored = track("att-filter-other");
    const root = `${DATA_DIR.replaceAll("\\", "/")}/attachments`;

    appendMessage(wanted, {
      id: "m-top",
      at: 1,
      role: "user",
      kind: "text",
      text: "attached file",
      attachments: [{ kind: "image", path: `${root}/alpha-1.png`, name: "a.png", mime: "image/png" }],
    });
    appendMessage(wanted, {
      id: "m-inline",
      at: 2,
      role: "user",
      kind: "text",
      text: `See below\n<attached-image path="${root}/beta-2.jpg" name="b.jpg" />`,
    } as Message);
    appendMessage(wanted, {
      id: "m-empty-arr",
      at: 3,
      role: "user",
      kind: "text",
      text: "empty attachments list",
      attachments: [],
    } as Message);
    appendMessage(wanted, {
      id: "m-tool-noise",
      at: 4,
      role: "bot",
      kind: "activity",
      tool: {
        name: "read_file",
        ok: true,
        output: `{"attachments":[{"path":"${root}/noise-3.png"}]} <attached-file name="x.txt" path="${root}/noise-4.txt" />`,
      },
    } as Message);
    appendMessage(wanted, {
      id: "m-plain-word",
      at: 5,
      role: "bot",
      kind: "text",
      text: "We talked about attachments earlier.",
    } as Message);
    appendMessage(ignored, {
      id: "m-other",
      at: 6,
      role: "user",
      kind: "text",
      text: "other thread",
      attachments: [{ kind: "image", path: `${root}/other-5.png`, name: "o.png", mime: "image/png" }],
    });
    prepared(
      "INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(wanted, "m-non-array", 7, "user", "text", null, JSON.stringify({ id: "m-non-array", at: 7, role: "user", kind: "text", attachments: "not-an-array" }));

    const parseSpy = vi.spyOn(JSON, "parse");
    const found = await attachmentNamesOf(new Set([wanted]), DATA_DIR);
    expect(found).toEqual(new Set(["alpha-1.png", "beta-2.jpg"]));
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it("yields to the event loop across slices on both per-thread and full-table paths, and survives a mid-scan reopen", async () => {
    const root = `${DATA_DIR.replaceAll("\\", "/")}/attachments`;

    // Per-thread path (<= 500 threads): one large thread with 320 rows.
    const largeThread = track("att-yield-single");
    for (let i = 0; i < 320; i++) {
      appendMessage(largeThread, {
        id: `m-${i}`,
        at: 100 + i,
        role: i % 2 ? "bot" : "user",
        kind: "text",
        text: `plain line ${i} mentioning attachments`,
        ...(i === 10 || i === 300 ? { attachments: [{ kind: "image" as const, path: `${root}/single-${i}.png`, name: "s.png", mime: "image/png" }] } : {}),
      });
    }

    let ticks = 0;
    let running = true;
    let reopened = false;
    const pump = () => {
      if (!running) return;
      ticks++;
      if (!reopened) {
        reopened = true;
        closeMessageDb();
      }
      setImmediate(pump);
    };
    setImmediate(pump);
    const callerSet = new Set([largeThread]);
    const singlePromise = attachmentNamesOf(callerSet, DATA_DIR);
    callerSet.clear();
    const singleResult = await singlePromise;
    running = false;
    expect(ticks).toBeGreaterThan(0);
    expect(singleResult).toEqual(new Set(["single-10.png", "single-300.png"]));

    // Full-table scan path (> 500 threads): 520 threads, 1 row each.
    const manyThreads: string[] = [];
    for (let i = 0; i < 520; i++) {
      const tid = track(`att-yield-many-${i}`);
      manyThreads.push(tid);
      appendMessage(tid, {
        id: "m0",
        at: 1_000 + i,
        role: "user",
        kind: "text",
        text: `thread ${i}`,
        ...(i === 5 || i === 515 ? { attachments: [{ kind: "image" as const, path: `${root}/many-${i}.png`, name: "m.png", mime: "image/png" }] } : {}),
      });
    }

    ticks = 0;
    running = true;
    reopened = false;
    setImmediate(pump);
    const manyResult = await attachmentNamesOf(new Set(manyThreads), DATA_DIR);
    running = false;
    expect(ticks).toBeGreaterThan(0);
    expect(manyResult).toEqual(new Set(["many-5.png", "many-515.png"]));
  });
});
