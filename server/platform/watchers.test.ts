import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { createWatchers, WATCHERS_PER_BOT, WATCHERS_PER_SERVER, WATCH_RETRY_S } from "./watchers.ts";

const MINUTE_MS = 60_000;
const order = { subject: "ann", resource: "order" };

function fixture() {
  const watchers = createWatchers();
  return {
    ...watchers,
    page(installation: string, scope = order, ms = MINUTE_MS) {
      const res = new EventEmitter() as ServerResponse;
      let state = "waiting";
      const over = watchers.wait(installation, scope, ms, res).then(() => { state = "over"; });
      return { over, leave: () => res.emit("close"), listeners: () => res.listenerCount("close"), state: () => state };
    },
  };
}

it("holds so many pages of one bot and of the server, and gives the place of one that left to the next", async () => {
  const f = fixture();
  const full = expect.objectContaining({ status: 429, message: "watch_limit", detail: { retryAfter: WATCH_RETRY_S } });
  const first = f.page("bot-0");
  for (let index = 1; index < WATCHERS_PER_BOT; index++) f.page("bot-0");
  expect(() => f.page("bot-0")).toThrow(full);
  for (let index = WATCHERS_PER_BOT; index < WATCHERS_PER_SERVER; index++) f.page(`bot-${1 + index % 48}`);
  expect(() => f.page("another")).toThrow(full);
  first.leave();
  first.leave();
  await first.over;
  const next = f.page("another");
  expect(() => f.page("bot-0")).toThrow(full);
  f.notify("bot-1");
  for (let index = 0; index < 64; index++) f.page("bot-1");
  expect(() => f.page("another")).toThrow(full);
  f.close();
  await next.over;
  expect(first.listeners() + next.listeners()).toBe(0);
});

it("keeps the server's last places for bots that use few, however busy the others are", () => {
  const f = fixture();
  const fill = (bot: string) => {
    let pages = 0;
    try { for (;; pages++) f.page(bot); } catch { return pages; }
  };
  expect(["a", "b", "c", "d"].map(fill)).toEqual([1024, 1024, 1024, 512]);
  expect(["a small shop", "its neighbour"].map(fill)).toEqual([64, 64]);
  f.close();
});

it("wakes who follows what changed, once, and everyone else when their time is up", async () => {
  const f = fixture();
  const ann = f.page("bot"), bob = f.page("bot", { ...order, subject: "bob" }), other = f.page("bot", { ...order, resource: "another" });
  const elsewhere = f.page("bot-2"), short = f.page("bot", { ...order, subject: "cy" }, 20);
  f.notify("bot", order);
  await ann.over;
  await short.over;
  expect([bob, other, elsewhere].map(page => page.state())).toEqual(["waiting", "waiting", "waiting"]);
  f.notify("bot");
  await Promise.all([bob.over, other.over]);
  expect(elsewhere.state()).toBe("waiting");
  f.close();
  await elsewhere.over;
});
