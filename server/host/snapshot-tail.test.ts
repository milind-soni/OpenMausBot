import { expect, it } from "vitest";

import type { MessagePage } from "../routes/threads.ts";
import { HeldTail, heldTail } from "./snapshot-tail.ts";

type Line = { id: string; role: "user" | "bot"; kind: string; text: string; parentId: string | null; peerAsk?: { botId: string; name: string } };

/** `length` replies in one branch, but for the person's own line at `asked` and a teammate's at `passedOn`. */
function chat(length: number, asked = -1, passedOn = -1): MessagePage {
  const messages = Array.from({ length }, (_, index): Line => ({
    id: `m${index}`, parentId: index ? `m${index - 1}` : null, kind: "text", text: `Line ${index}`, role: index === asked || index === passedOn ? "user" : "bot",
    ...(index === passedOn ? { peerAsk: { botId: "b1", name: "Atlas" } } : {}),
  }));
  return { messages, hasMore: true, activeLeafId: messages.at(-1)!.id } as unknown as MessagePage;
}
const span = (page: MessagePage | undefined) => page && [page.messages[0]!.id, page.messages.at(-1)!.id, page.hasMore];

it("shows each reader the rows back to where they read up to, from one reading for all", () => {
  const tail = new HeldTail(chat(200, 100, 185), 20, 200);
  const to = (cursorId?: string) => span(tail.shownTo(cursorId, 20, 200));
  expect(to(), "to the person's own line").toEqual(["m100", "m199", true]);
  expect(to("m90"), "which is later than theirs").toEqual(["m100", "m199", true]);
  expect(to("not among the newest 200")).toEqual(["m100", "m199", true]);
  expect(to("m170")).toEqual(["m170", "m199", true]);
  expect(to("m195"), "never less than 20").toEqual(["m180", "m199", true]);
});

it("does not know the rows of somebody who read less than the one it was made for, where no person wrote", () => {
  const tail = new HeldTail(chat(200), 20, 200, "m140");
  expect(span(tail.shownTo("m140", 20, 200))).toEqual(["m140", "m199", true]);
  expect(span(tail.shownTo("m160", 20, 200))).toEqual(["m160", "m199", true]);
  expect(span(tail.shownTo(undefined, 20, 200))).toEqual(["m180", "m199", true]);
  expect(tail.shownTo("m139", 20, 200)).toBeUndefined();
  expect([tail.shownTo("m160", 30, 200), tail.shownTo("m160", 20, 100)], "asked for otherwise").toEqual([undefined, undefined]);
});

it("reads a conversation again only for a reader whose line lies further back than what is kept", () => {
  const kept = new Map<string, HeldTail>(), read: number[] = [];
  const tails = { keptTail: (id: string) => kept.get(id), keepTail: (id: string, tail: HeldTail) => { kept.set(id, tail); } };
  const show = (cursorId?: string) => span(heldTail((limit) => { read.push(limit); return chat(limit); }, 20, 200, cursorId, { tails, threadId: "t" }));
  expect([show(), show("m190"), read.length]).toEqual([["m180", "m199", true], ["m180", "m199", true], 1]);
  expect([show("m50"), show("m120"), show(), read.length]).toEqual([["m50", "m199", true], ["m120", "m199", true], ["m180", "m199", true], 2]);
});

it("leaves a conversation shown whole as it was read, and tells of more only when there is more", () => {
  const whole = { ...chat(15), hasMore: false };
  expect(new HeldTail(whole, 20, 200).shownTo(undefined, 20, 200)).toEqual(whole);
  expect(new HeldTail(chat(30, 0), 20, 30).shownTo(undefined, 20, 30)).toEqual(chat(30, 0));
  expect(span(new HeldTail({ ...chat(30), hasMore: false }, 20, 200).shownTo(undefined, 20, 200)), "cut from a conversation read whole").toEqual(["m10", "m29", true]);
});

it("shows every reader of a branched conversation what a tail made for them alone holds", () => {
  let seed = 7;
  const roll = (below: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(seed / 2_147_483_648 * below); };
  for (let round = 0; round < 300; round++) {
    const length = 1 + roll(40), asks = roll(3);
    const messages = Array.from({ length }, (_, index): Line => ({
      id: `m${index}`, text: `Line ${index}`, role: roll(12) < asks ? "user" : "bot", kind: ["text", "text", "activity", "screen"][roll(4)]!,
      parentId: !index || !roll(25) ? null : `m${roll(6) ? index - 1 : roll(index)}`, ...(roll(2) ? { peerAsk: { botId: "b1", name: "Atlas" } } : {}),
    }));
    const page = { messages, hasMore: roll(2) === 0, activeLeafId: roll(8) ? `m${length - 1 - roll(Math.min(3, length))}` : null } as unknown as MessagePage;
    const floor = roll(10), shared = new HeldTail(page, floor, 40);
    for (const cursorId of [undefined, "elsewhere", ...messages.map((line) => line.id)]) {
      const alone = new HeldTail(page, floor, 40, cursorId).shownTo(cursorId, floor, 40)!, theirs = shared.shownTo(cursorId, floor, 40);
      expect(alone.messages).toEqual(messages.slice(length - alone.messages.length));
      expect(alone.messages.length).toBeGreaterThanOrEqual(Math.min(floor, length));
      if (theirs) expect(theirs).toEqual(alone);
      else expect(alone.messages[0]).toMatchObject({ id: cursorId });
    }
  }
});
