import { describe, expect, it } from "vitest";

import type { HeadlessClient } from "./client.ts";
import { resolveTarget, wholeId, type VerbContext } from "./context.ts";

type Rec = Record<string, any>;

const PRICES = "9725008f-ab8c-481c-92ce-f9679b01aeb0";
const OTHER = "9725aaaa-ab8c-481c-92ce-f9679b01aeb0";

function target(flags: Rec, positional?: string, fleet: Rec | null = {
  bots: [{ id: "scout-1", name: "Scout", tasks: [{ threadId: PRICES }, { threadId: OTHER }] }, { id: "twin-1", name: "Twin" }, { id: "twin-2", name: "twin" }],
  groups: [{ id: "launch-1", name: "Launch", threadId: "r1" }, { id: "dm-1", name: "Private", dm: true }],
}) {
  let reads = 0;
  const client = { json: async () => { reads++; if (!fleet) throw new Error("not reachable"); return fleet; } } as unknown as HeadlessClient;
  const found = resolveTarget({ verb: "run", flags, client: async () => client } as unknown as VerbContext, positional);
  return { found, reads: () => reads };
}

describe("the bot, room or conversation a command names", () => {
  it("takes a name wherever it takes an id", async () => {
    await expect(target({ bot: "scout" }).found).resolves.toEqual({ type: "bot", id: "scout-1", name: "Scout" });
    await expect(target({ channel: "Launch" }).found).resolves.toEqual({ type: "channel", id: "launch-1", name: "Launch" });
    await expect(target({ bot: "scout-1" }).found).resolves.toEqual({ type: "bot", id: "scout-1" });
  });

  it("sends an id it cannot settle as it was typed, and asks nothing for a whole one", async () => {
    await expect(target({ bot: "a-bot-the-list-leaves-out" }).found).resolves.toEqual({ type: "bot", id: "a-bot-the-list-leaves-out" });
    await expect(target({ bot: "scout" }, undefined, null).found).resolves.toEqual({ type: "bot", id: "scout" });
    const whole = target({ bot: PRICES });
    await whole.found;
    expect(whole.reads()).toBe(0);
  });

  it("never picks between two, and guesses only in words", async () => {
    await expect(target({ bot: "Twin" }).found).rejects.toMatchObject({ exitCode: 2, message: '"Twin" names 2 bots: twin-1, twin-2' });
    await expect(target({ bot: "Scuot" }).found).rejects.toMatchObject({ exitCode: 7, hint: expect.stringContaining("did you mean Scout?") });
    await expect(target({}, "Lanch").found).rejects.toMatchObject({ exitCode: 2, hint: expect.stringContaining("did you mean Launch?") });
    await expect(target({ channel: "Private" }).found).resolves.toEqual({ type: "channel", id: "Private" });
  });

  it("finds a conversation by the start of its id, unless two begin so", async () => {
    await expect(target({ thread: "9725008f" }).found).resolves.toMatchObject({ id: "scout-1", taskId: PRICES });
    expect(() => wholeId([PRICES, "9725008f-0000"], "9725008f")).toThrow(/2 conversations/);
    expect([wholeId([PRICES], PRICES), wholeId([PRICES], "9725"), wholeId([PRICES], "abcdef12")]).toEqual([PRICES, undefined, undefined]);
  });
});
