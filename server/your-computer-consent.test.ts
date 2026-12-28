import { describe, expect, it } from "vitest";

import { botsWorking } from "./bots-working.ts";
import { Store } from "./store.ts";
import { askToUseYourComputer, cancelYourComputerAsks, claimWithYourComputerConsent, resolveYourComputerAsk, yourComputerCallFrom, yourComputerCallWaits, YourComputerDeclined } from "./your-computer-consent.ts";

describe("claimWithYourComputerConsent", () => {
  const run = (levels: boolean[], answer: "allow" | "deny" = "allow") => {
    const steps: string[] = [];
    let reads = 0;
    const askNow = () => levels[Math.min(reads++, levels.length - 1)];
    const ask = async () => { steps.push("ask"); if (answer === "deny") throw new YourComputerDeclined("no"); };
    const bind = async () => { steps.push("bind"); };
    return { steps, done: claimWithYourComputerConsent(askNow, ask, bind) };
  };

  it("never asks at Full access, before or after the wait", async () => {
    const { steps, done } = run([false, false]);
    await done;
    expect(steps).toEqual(["bind"]);
  });

  it("asks once, before the wait, below Full access", async () => {
    const { steps, done } = run([true, true]);
    await done;
    expect(steps).toEqual(["ask", "bind"]);
  });

  it("asks after the wait when the thread dropped to Ask while it waited", async () => {
    const { steps, done } = run([false, true]);
    await done;
    expect(steps).toEqual(["bind", "ask"]);
  });

  it("fails the claim when the person denies after the wait", async () => {
    const { steps, done } = run([false, true], "deny");
    await expect(done).rejects.toBeInstanceOf(YourComputerDeclined);
    expect(steps).toEqual(["bind", "ask"]);
  });
});

describe("what a call on the person's computer asks about", () => {
  it("asks about their files for a file call, and about the app or site otherwise", () => {
    expect(yourComputerCallFrom(new URLSearchParams("files=1"))).toEqual({ files: true });
    expect(yourComputerCallFrom(new URLSearchParams("files=1&app=Chrome"))).toEqual({ files: true });
    expect(yourComputerCallFrom(new URLSearchParams("files=yes&app=Chrome"))).toEqual({ app: "Chrome" });
    expect(yourComputerCallFrom(new URLSearchParams(""))).toBeUndefined();
  });
});

describe("a room turn that asks to use the person's computer", () => {
  it.each(["allowed", "denied", "closed"] as const)("waits on them until the card is %s, then works again", async (end) => {
    const store = new Store(() => ({ instanceId: "claude", model: "m" }));
    const bot = store.createBot({ name: "Scout" });
    const { threadId } = store.createGroup("Launch", [bot.id]);
    store.setActivity(bot.id, "working", threadId);
    const returned = yourComputerCallWaits({ threadId, generation: "turn" });
    const asked = askToUseYourComputer({ store }, bot, { threadId, generation: "turn" }).then(() => "allowed", () => "refused");
    expect(store.roomActivities.of(bot.id, threadId).activity).toBe("waiting-on-you");
    expect(botsWorking(store)).toBe(false);
    if (end === "closed") cancelYourComputerAsks(threadId, "turn");
    else resolveYourComputerAsk(store.messagesFor(threadId).at(-1)!.card!.requestId!, end === "allowed" ? "allow" : "deny");
    expect(await asked).toBe(end === "allowed" ? "allowed" : "refused");
    expect(store.roomActivities.of(bot.id, threadId).activity).toBe("working");
    expect(botsWorking(store)).toBe(true);
    returned();
  });
});
