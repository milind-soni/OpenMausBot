import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ now: 0, most: 0, all: 0, held: null as Promise<void> | null }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, readdir: async (...args: Parameters<typeof real.readdir>) => {
    reads.all++;
    reads.most = Math.max(reads.most, ++reads.now);
    try {
      await reads.held;
      return await (real.readdir as (...all: unknown[]) => Promise<unknown>)(...args);
    } finally { reads.now--; }
  } };
});
const { createPublishedApps } = await import("./published-apps.ts");

const BOTS = 8;
let dir = "", clock = 0;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-published-walk-")); clock = 0; Object.assign(reads, { now: 0, most: 0, all: 0, held: null }); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const owner = { kind: "loopback" } as never;
const everything = { everything: true, member: false, filtersThreads: false, bot: () => true, thread: () => true, level: () => "edit" } as never;
function made(extra: object = {}) {
  const bots = Array.from({ length: BOTS }, (_, i) => ({ id: `bot-${i}`, name: `Bot ${i}`, threadId: `t-${i}` }));
  for (const bot of bots) {
    mkdirSync(join(dir, "bots", bot.id), { recursive: true });
    writeFileSync(join(dir, "bots", bot.id, ".netlify-site.json"), JSON.stringify({ siteId: bot.id, url: `https://${bot.id}.netlify.app/` }));
  }
  mkdirSync(join(dir, "attachments"));
  return createPublishedApps({ bots: () => bots, rooms: () => [], messages: () => [], workspace: (id) => join(dir, "bots", id), attachments: join(dir, "attachments"), ownFolder: (botId, threadId) => join(dir, "own", botId, threadId), pages: () => [],
    unpublishPage: async () => ({ status: 200, text: "" }), netlifyToken: () => null, ownChat: () => false, home: "/nobody", env: {}, now: () => clock, ...extra });
}

it("reads the folders of two bots at a time, so a drive that gives no answer leaves file threads to the rest of the server", async () => {
  expect(await made().list(everything, owner)).toHaveLength(BOTS);
  expect(reads.most).toBe(2);
});

it("reads each bot's folders once for one list, however long that takes", async () => {
  const hosted = { key: "shop", title: "Shop", state: "live", url: "https://shop.example/", publishedAt: 1, createdAt: 1, visibility: "public" };
  const hosting = { available: () => true, list: async () => { clock += 60_000; return { apps: [hosted], allowance: { apps: { used: 1, max: 5 } } }; }, keyFor: async () => null };
  const apps = made({ included: { hosting, publisher: {} } });
  expect(await apps.list(everything, owner)).toHaveLength(BOTS + 1);
  const once = reads.all;
  clock += 60_000;
  await apps.lists(everything, owner, "https://bot-1.netlify.app/");
  expect(reads.all).toBe(2 * once);
  expect(once).toBe(BOTS);
});

it("shares a read that is still going on, however long ago it began", async () => {
  let answer!: () => void;
  reads.held = new Promise((resolve) => { answer = resolve; });
  const apps = made(), first = apps.list(everything, owner);
  await vi.waitFor(() => expect(reads.now).toBe(2));
  clock += 60_000;
  const second = apps.list(everything, owner);
  answer();
  expect(await second).toEqual(await first);
  expect(reads.all).toBe(BOTS);
});
