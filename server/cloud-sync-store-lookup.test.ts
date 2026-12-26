import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { CloudSyncStore, walkAll } from "./cloud-sync-store.ts";

vi.mock("node:fs", { spy: true });

it("reads no other conversation's folder to find one by its id", () => {
  const home = mkdtempSync(join(tmpdir(), "omb-sync-lookup-"));
  const dataDir = join(home, ".openmausbot");
  const base = join(dataDir, "task-workspaces");
  for (const botId of ["bot1", "bot1-x", "bot2"]) {
    for (let index = 0; index < 20; index++) {
      const dir = join(base, botId, `thread${index}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "report.md"), "x");
    }
  }
  const store = new CloudSyncStore({ dataDir });
  try {
    const conversationsRead = (work: () => void) => {
      vi.mocked(readdirSync).mockClear();
      vi.mocked(lstatSync).mockClear();
      work();
      const calls: Array<readonly unknown[]> = [...vi.mocked(readdirSync).mock.calls, ...vi.mocked(lstatSync).mock.calls];
      const paths = calls.map(([path]) => String(path)).filter((path) => path.startsWith(base + sep));
      return new Set(paths.map((path) => path.slice(base.length + 1).split(sep)).filter((parts) => parts.length > 1).map((parts) => parts.slice(0, 2).join("/")));
    };
    const pc = store.register({ computerId: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", computerName: "PC", pcPath: "/p", name: "P" });
    expect(conversationsRead(() => walkAll({ kind: "folders", root: base })).size).toBe(60);
    expect(conversationsRead(() => expect(store.folder("bot-bot1-thread7")?.threadId).toBe("thread7"))).toEqual(new Set(["bot1/thread7"]));
    expect(conversationsRead(() => expect(store.folder("bot-bot1-x-thread7")?.botId).toBe("bot1-x"))).toEqual(new Set(["bot1-x/thread7"]));
    expect(conversationsRead(() => expect(store.folder("bot-bot1-gone")).toBeUndefined())).toEqual(new Set());
    expect(conversationsRead(() => expect(store.folder(pc.id)?.kind).toBe("pc"))).toEqual(new Set());
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("looks at no more files to find a folder by its id when it holds more", () => {
  const home = mkdtempSync(join(tmpdir(), "omb-sync-lookup-"));
  const dir = join(home, "data", "task-workspaces", "bot1", "thread1");
  mkdirSync(dir, { recursive: true });
  const store = new CloudSyncStore({ dataDir: join(home, "data") });
  try {
    const looks = (files: number) => {
      for (let index = 0; index < files; index++) writeFileSync(join(dir, `${index}.md`), "x");
      vi.mocked(lstatSync).mockClear();
      expect(store.folder("bot-bot1-thread1")?.threadId).toBe("thread1");
      return vi.mocked(lstatSync).mock.calls.length;
    };
    const few = looks(1);
    expect(looks(100)).toBe(few);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
