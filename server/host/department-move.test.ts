import { expect, it, vi } from "vitest";

import type { BotRecord, GroupRecord, StoreChange } from "../store.ts";
import type { MemberStream } from "./sharing-change.ts";
import { watchDepartmentMoves } from "./department-move.ts";

function office() {
  const bots = [{ id: "pay", section: "Sales" }, { id: "desk", section: "Sales" }] as BotRecord[];
  const groups = [{ id: "room", memberIds: ["pay", "desk"] }] as GroupRecord[];
  const listeners: Array<(change: StoreChange) => void> = [];
  const store = { bots, groups, bot: (id: string) => bots.find((bot) => bot.id === id) ?? null, onChange: (listener: (change: StoreChange) => void) => { listeners.push(listener); return () => {}; } };
  const sees: Record<string, string[]> = { bob: ["pay", "desk", "room"], cara: [] };
  const open = (email: string, kind: "member" | "all" = "member"): MemberStream => ({ viewer: { kind, email }, seen: { bots: new Set(sees[email]!.filter((id) => id !== "room")), groups: new Set(sees[email]!.filter((id) => id === "room")) } });
  const streams = new Set<MemberStream>();
  const audienceChanged = vi.fn<(keep: ReadonlySet<MemberStream>) => void>(), unreadable = { now: false };
  watchDepartmentMoves({ store, streams, forgetVisibility: () => { if (unreadable.now) throw new Error("unreadable"); }, audienceChanged,
    visibleTo: (viewer) => ({ bot: (id: string) => sees[viewer.email!]!.includes(id), group: (id: string) => sees[viewer.email!]!.includes(id) }) as never });
  const change = (id: string, patch: Partial<BotRecord>) => { Object.assign(store.bot(id)!, patch); for (const listener of listeners) listener({ type: "bot", botId: id }); };
  return { sees, open, streams, audienceChanged, change, unreadable };
}

it("keeps the windows that already show what their person sees now, and only those", async () => {
  const { sees, open, streams, audienceChanged, change } = office();
  const told = open("bob"), missedBot = open("bob"), missedRoom = open("bob"), cara = open("cara");
  for (const stream of [told, missedBot, missedRoom, cara]) streams.add(stream);
  sees.bob = ["desk"];
  for (const stream of [told, missedRoom]) stream.seen.bots.delete("pay");
  for (const stream of [told, missedBot]) stream.seen.groups.delete("room");
  change("pay", { section: "Ops" });
  expect(audienceChanged, "not before the request's other changes are made").not.toHaveBeenCalled();
  await Promise.resolve();
  expect([...audienceChanged.mock.calls[0]![0]]).toEqual([told, cara]);
});

it("counts a department, an archived bot and one brought back as a move, several at once as one, and nothing else", async () => {
  const { audienceChanged, change } = office();
  const calls = async (...changes: Array<[string, Partial<BotRecord>]>) => {
    audienceChanged.mockClear();
    for (const [id, patch] of changes) change(id, patch);
    await Promise.resolve();
    return audienceChanged.mock.calls.length;
  };
  expect(await calls(["pay", { name: "Payroll" }], ["pay", { section: " Sales " }])).toBe(0);
  expect(await calls(["pay", { section: "Ops" }], ["desk", { section: undefined }])).toBe(1);
  expect(await calls(["pay", { hidden: true }])).toBe(1);
  expect(await calls(["pay", { hidden: false }])).toBe(1);
});

it("keeps no window when who sees what can't be read, and an error there or while ending them stops nothing", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { open, streams, audienceChanged, change, unreadable } = office();
  streams.add(open("bob"));
  unreadable.now = true;
  change("pay", { section: "Ops" });
  await Promise.resolve();
  expect(audienceChanged.mock.calls.map(([keep]) => keep.size)).toEqual([0]);
  unreadable.now = false;
  audienceChanged.mockImplementationOnce(() => { throw new Error("disk full"); });
  change("pay", { section: "Sales" });
  await Promise.resolve();
  expect(audienceChanged).toHaveBeenCalledTimes(2);
  change("pay", { section: "Ops" });
  await Promise.resolve();
  expect(audienceChanged, "and the next move is told").toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});
