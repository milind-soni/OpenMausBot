import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createAppFileSendGuard } from "./app-file-guard.ts";
import { createAppFileOrigins, sha256Of, UNATTENDED_CANNOT_SEND_APP_FILE } from "./app-file-origins.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { applies?: boolean; unwatched?: Array<[string, string]>; handoffs?: Array<{ id: string; botId: string; threadId: string; parentId?: string }> } = {}) {
  const data = realpathSync.native(mkdtempSync(join(tmpdir(), "app-file-guard-")));
  dirs.push(data);
  const taskWorkspaces = join(data, "task-workspaces");
  const saved = join(taskWorkspaces, "b1", "t1", "inbox", "apps", "google-drive", "google-drive-0a1b2c3d.pdf");
  mkdirSync(join(saved, ".."), { recursive: true });
  writeFileSync(saved, "%PDF from Drive");
  const origins = createAppFileOrigins({ file: join(data, "app-file-origins.json"), taskWorkspaces });
  origins.record(sha256Of(Buffer.from("%PDF from Drive")));
  const copy = join(taskWorkspaces, "b1", "t1", "report-final.pdf");
  writeFileSync(copy, "%PDF from Drive");
  const own = join(taskWorkspaces, "b1", "t1", "notes.txt");
  writeFileSync(own, "the bot's own notes");
  const unwatched = new Set((options.unwatched ?? [["b1", "t1"]]).map(([bot, thread]) => `${bot}/${thread}`));
  const handoffs = options.handoffs ?? [];
  const guard = createAppFileSendGuard({
    origins, applies: () => options.applies ?? true,
    unwatched: (botId, threadId) => unwatched.has(`${botId}/${threadId}`),
    handoffs: () => handoffs, handoff: (id) => handoffs.find((one) => one.id === id),
  });
  return { guard, saved, copy, own };
}

describe("a file a connected app gave, in a run nobody watches", () => {
  it("is not uploaded to an app, by its place or by its bytes once moved; other files are", () => {
    const { guard, saved, copy, own } = setup();
    expect(guard.uploadRefusal("b1", "t1", [{ path: saved }])).toBe(UNATTENDED_CANNOT_SEND_APP_FILE);
    expect(guard.uploadRefusal("b1", "t1", [{ path: copy, sha256: sha256Of(Buffer.from("%PDF from Drive")) }])).toBe(UNATTENDED_CANNOT_SEND_APP_FILE);
    expect(guard.uploadRefusal("b1", "t1", [{ path: own, sha256: sha256Of(Buffer.from("the bot's own notes")) }])).toBeNull();
  });

  it("is not handed to a web page through the browser's upload tool", async () => {
    const { guard, saved, copy, own } = setup();
    expect(await guard.pageRefusal("b1", "t1", [own, saved])).toBe(UNATTENDED_CANNOT_SEND_APP_FILE);
    expect(await guard.pageRefusal("b1", "t1", [copy])).toBe(UNATTENDED_CANNOT_SEND_APP_FILE);
    expect(await guard.pageRefusal("b1", "t1", [own])).toBeNull();
  });

  it("is not attached to a mail, in words that fit the Email tool's own line", () => {
    const { guard, saved, own } = setup();
    expect(() => guard.checkAttachment("b1", "t1", saved, Buffer.from("%PDF from Drive"))).toThrow(UNATTENDED_CANNOT_SEND_APP_FILE.replace(/\.$/, ""));
    try { guard.checkAttachment("b1", "t1", saved, Buffer.from("%PDF from Drive")); } catch (error) {
      expect(`${saved} could not be attached: ${(error as Error).message}. Attach only files`).not.toContain("..");
    }
    expect(() => guard.checkAttachment("b1", "t1", own, Buffer.from("the bot's own notes"))).not.toThrow();
  });

  it("is not sent on by a teammate doing work a scheduled run handed it, however far down", () => {
    const handoffs = [{ id: "n1", botId: "b1", threadId: "t1" }, { id: "n2", botId: "b2", threadId: "t2", parentId: "n1" }, { id: "n3", botId: "b3", threadId: "t3", parentId: "n2" }];
    const { guard, copy } = setup({ unwatched: [["b1", "t1"]], handoffs });
    const sha256 = sha256Of(Buffer.from("%PDF from Drive"));
    expect(guard.uploadRefusal("b3", "t3", [{ path: copy, sha256 }])).toBe(UNATTENDED_CANNOT_SEND_APP_FILE);
    expect(guard.unattended("b2", "t2")).toBe(true);
    // Work a person started is watched all the way down.
    const watched = setup({ unwatched: [], handoffs });
    expect(watched.guard.uploadRefusal("b3", "t3", [{ path: watched.copy, sha256 }])).toBeNull();
  });

  it("goes as before where a person watches, and wherever the server does not save app files", async () => {
    const watched = setup({ unwatched: [] });
    expect(watched.guard.uploadRefusal("b1", "t1", [{ path: watched.saved }])).toBeNull();
    expect(await watched.guard.pageRefusal("b1", "t1", [watched.saved])).toBeNull();
    const desktop = setup({ applies: false });
    expect(desktop.guard.uploadRefusal("b1", "t1", [{ path: desktop.saved }])).toBeNull();
    expect(() => desktop.guard.checkAttachment("b1", "t1", desktop.saved, Buffer.from("%PDF from Drive"))).not.toThrow();
  });
});
