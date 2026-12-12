import { readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { APP_DOCS_SWEEP_GRACE_MS } from "../app-docs.ts";
import { createChatApps } from "../chat-apps.ts";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { createLocalApps } from "./service.ts";
import { localAppsFile, withLocalAppDocs } from "./store.ts";

it("skips the startup sweep on an unreadable saved-app catalog and resumes collection after recovery", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "fixture" }));
  const bot = store.createBot({ name: "Fixture" });
  const apps = createChatApps({ store, dataDir: DATA_DIR, references: withLocalAppDocs(DATA_DIR), sweeps: false });
  const saved = createLocalApps({ chat: store, docs: apps.docs, dataDir: DATA_DIR });
  let reopened: ReturnType<typeof createChatApps> | undefined;
  let recovered: ReturnType<typeof createLocalApps> | undefined;
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const made = await apps.createAppCard({ bot, threadId: bot.threadId, input: { tool: "show_html", title: "Saved board", html: "<p>Keep this board</p>" } });
    if (!made.ok || !made.messageId) throw new Error("fixture page was not created");
    const added = saved.save({ botId: bot.id, threadId: bot.threadId, messageId: made.messageId });
    if (!added.ok) throw new Error("fixture app was not saved");
    const doc = added.app.versions[0]!.doc;
    expect(store.deleteBot(bot.id)).toBe(true);
    const before = readFileSync(localAppsFile(DATA_DIR), "utf8");
    const aged = new Date(Date.now() - APP_DOCS_SWEEP_GRACE_MS - 1_000);
    for (const kind of ["doc", "html"]) {
      const dir = join(DATA_DIR, "app-docs", kind);
      for (const name of readdirSync(dir)) utimesSync(join(dir, name), aged, aged);
    }
    expect(apps.sweep()).toBe(0);
    expect(saved.document(added.app.id)?.srcdoc).toContain("Keep this board");
    saved.close();
    apps.close();
    writeFileSync(localAppsFile(DATA_DIR), "{incomplete-json");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    reopened = createChatApps({ store, dataDir: DATA_DIR, references: withLocalAppDocs(DATA_DIR) });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(logged).toHaveBeenCalledWith("chat apps: document sweep failed", expect.any(Error));
    expect(reopened.docs.read(doc)?.html).toContain("Keep this board");
    expect(readFileSync(localAppsFile(DATA_DIR), "utf8")).toBe("{incomplete-json");

    writeFileSync(localAppsFile(DATA_DIR), before);
    recovered = createLocalApps({ chat: store, docs: reopened.docs, dataDir: DATA_DIR });
    expect(recovered.document(added.app.id)?.srcdoc).toContain("Keep this board");
    expect(reopened.sweep()).toBe(0);
    const other = store.createBot({ name: "Another board" });
    const page = await reopened.createAppCard({ bot: other, threadId: other.threadId, input: { tool: "show_html", title: "New", html: "<p>New</p>" } });
    if (!page.ok || !page.messageId) throw new Error("new page was not created");
    expect(recovered.save({ botId: other.id, threadId: other.threadId, messageId: page.messageId }).ok).toBe(true);
    expect(recovered.remove(added.app.id)).toBe(true);
    expect(reopened.sweep()).toBeGreaterThan(0);
    expect(reopened.docs.read(doc)).toBeNull();
  } finally {
    recovered?.close();
    reopened?.close();
    saved.close();
    apps.close();
    vi.useRealTimers();
    logged.mockRestore();
  }
});
