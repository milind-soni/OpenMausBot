import { equal } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../server/store.ts";

function medianMs(run: () => unknown) {
  for (let i = 0; i < 20; i++) run();
  const samples: number[] = [];
  for (let i = 0; i < 101; i++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  return Number(samples.sort((a, b) => a - b)[50]!.toFixed(4));
}

const directory = mkdtempSync(join(tmpdir(), "omb-chat-store-"));
process.env.HOME = process.env.USERPROFILE = directory;
process.env.OMB_DATA_DIR = join(directory, "data");
const db = await import("../server/message-db.ts");
const { Store } = await import("../server/store.ts");

try {
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch }));
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  for (const count of [100, 1_000, 10_000, 50_000]) {
    const thread = store.createBot({}, { seedMessages: false }).threadId;
    const messages: Message[] = [];
    for (let i = 0; i < count; i++) {
      messages.push({ id: randomUUID(), parentId: messages.at(-1)?.id ?? null, at: i, role: i % 2 ? "bot" : "user",
        kind: "text", text: "Synthetic chat message.", turnId: String(i) });
    }
    const last = messages.at(-1)!;
    store.importTranscript(thread, messages, last.id);
    equal(store.activePath(thread).length, count);
    const pathMs = medianMs(() => store.activePath(thread));
    let patch = 0;
    const patchMs = medianMs(() => store.patchMessage(thread, last.id, { text: String(++patch) }));
    equal(store.activePath(thread).at(-1)?.text, String(patch));
    const finishMs = medianMs(() => {
      store.patchMessage(thread, last.id, { turnTerminal: false });
      store.markTerminalAssistantMessage(thread, last.turnId!);
    });
    equal(store.activePath(thread).at(-1)?.turnTerminal, true);
    const edit = store.branchMessage(thread, messages[count / 2]!.id, "Edit")!;
    equal(store.activePath(thread).at(-1)?.id, edit.id);
    equal(store.activePath(thread).length, count / 2 + 1);
    const editedPathMs = medianMs(() => store.activePath(thread));
    console.log(JSON.stringify({ count, pathMs, patchMs, finishMs, editedPathMs }));
  }
} finally {
  db.closeMessageDb();
  rmSync(directory, { recursive: true, force: true });
}
