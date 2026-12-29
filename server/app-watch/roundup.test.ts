import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { at, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(() => {
  w = world({ start: "08:00" });
  w.watcher();
  w.verdict = () => "roundup";
});
afterEach(() => w.end());
const titles = (threadId = "mailer-main") => w.said(threadId).map((said) => said.split("\n")[0]);

it("goes out at 9:00, 13:00 and 18:00 with what came since, newest first, with no AI and no urgent alert", async () => {
  w.arrive("Early");
  await w.until("08:59");
  expect(w.allSaid()).toEqual([]);
  expect(w.engine.nextWakeAt()).toBe(at("09:00"));
  await w.until("09:00");
  expect(w.said("mailer-main")).toEqual(["New in your Gmail\n\nDana: Early"]);
  await w.until("12:58");
  w.arrive("Noon 1");
  await w.until("12:59");
  w.arrive("Noon 2", { from: "Bo <bo@x.com>" });
  await w.until("13:01");
  w.arrive("Evening");
  await w.until("17:59");
  expect(w.said("mailer-main").slice(1)).toEqual(["New in your Gmail\n\nBo: Noon 2\n\nDana: Noon 1"]);
  await w.until("18:00");
  expect(titles().at(-1)).toBe("New in your Gmail");
  await w.until("2026-12-29T13:05");
  expect(titles()).toHaveLength(3);
  expect(w.alerts.map((alert) => alert.urgent)).toEqual([false, false, false]);
  expect(w.count("write")).toBe(0);
});

it("lists ten and says how many more there are", async () => {
  for (let i = 1; i <= 12; i += 1) w.arrive(`Mail ${i}`, { at: Date.now() + i });
  await w.until("09:00");
  const [head, ...lines] = w.said("mailer-main")[0]!.split("\n\n");
  expect([head, lines.length, lines[0], lines[9]]).toEqual(["New in your Gmail", 10, "Dana: Mail 12", "Dana: Mail 3"]);
  expect(w.small("mailer-main")).toContain("and 2 more");
});

it("leaves out what the person answered, and is no message when nothing is left", async () => {
  w.arrive("One", { threadId: "a" });
  w.arrive("Two", { threadId: "b" });
  await w.until("08:30");
  w.writes("a");
  await w.until("09:00");
  expect(w.said("mailer-main")).toEqual(["New in your Gmail\n\nDana: Two"]);
  w.arrive("Three", { threadId: "c" });
  await w.until("12:00");
  w.writes("c");
  await w.until("18:01");
  expect(titles()).toHaveLength(1);
  expect(w.saved().items).toEqual([]);
});

it("goes out at the next hour that is in the day when the computer slept through its time", async () => {
  w.arrive("Early");
  await w.seconds(10);
  w.time("11:20");
  await w.engine.tick();
  expect(titles()).toEqual(["New in your Gmail"]);
  w.arrive("Late");
  await w.seconds(10);
  w.time("21:30");
  await w.engine.tick();
  expect(titles()).toHaveLength(1);
  w.time("2026-12-29T09:00");
  await w.engine.tick();
  expect(titles()).toHaveLength(2);
});

it("lists two accounts of one app together, and two bots apart", async () => {
  w.watcher("mailer", "ca_2");
  w.watcher("second", "ca_3");
  w.arrive("One");
  w.arrive("Two", {}, "ca_2");
  w.arrive("Three", {}, "ca_3");
  await w.until("09:00");
  expect([titles(), titles("second-main")]).toEqual([["New in your Gmail"], ["New in your Gmail"]]);
});

it("waits while its bot is paused, and is dropped with the chat it belongs to", async () => {
  w.arrive("One");
  await w.seconds(10);
  w.paused.add("mailer");
  await w.until("10:00");
  expect([w.allSaid(), w.engine.nextWakeAt()]).toEqual([[], null]);
  w.removeChat("mailer", "mailer-main");
  w.paused.clear();
  await w.until("10:02");
  expect([w.allSaid(), w.alerts, w.saved().items]).toEqual([[], [], []]);
});

it("goes out all the same when a conversation cannot be read", async () => {
  w.arrive("One");
  await w.seconds(10);
  w.down.add("thread");
  await w.until("09:00");
  expect(titles()).toEqual(["New in your Gmail"]);
});

it("one chat that cannot be posted in does not stop the others", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  w.watcher("second", "ca_2");
  w.arrive("One");
  w.arrive("Two", {}, "ca_2");
  const { appendMessage } = w.store;
  w.store.appendMessage = (threadId, message) => { if (threadId === "mailer-main") throw new Error("locked"); return appendMessage(threadId, message); };
  await w.until("09:00");
  expect(titles("second-main")).toEqual(["New in your Gmail"]);
  w.store.appendMessage = appendMessage;
  await w.until("09:01");
  expect(titles()).toEqual(["New in your Gmail"]);
});
