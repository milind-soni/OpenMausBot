import { describe, expect, it, vi } from "vitest";

import { createLivePageWake, type LivePageWakeDeps } from "./live-page-wake.ts";

const INPUT = { threadId: "t1", botId: undefined, prompt: "[Live page: …]" };

function wake(more: Partial<LivePageWakeDeps> = {}) {
  const start = vi.fn(async () => undefined);
  const deps: LivePageWakeDeps = {
    bot: () => ({ id: "scout" }), room: () => false, directChat: () => true, busy: () => false, start, ...more,
  };
  return { wake: createLivePageWake(deps), start: deps.start as typeof start };
}

describe("waking a live page's bot", () => {
  it("starts the bot in its own chat with the host's note, as outside work, not the person's request", async () => {
    const { wake: run, start } = wake();
    expect(await run(INPUT)).toBe("started");
    expect(start).toHaveBeenCalledWith("scout", INPUT.prompt, { threadId: "t1", cardContinuation: true, ownRoot: true, origin: { kind: "outside" } });
  });

  it("skips a room, a conversation that is not the bot's own, and a bot that is gone", async () => {
    for (const more of [{ room: () => true }, { directChat: () => false }, { bot: () => null }]) {
      const { wake: run, start } = wake(more);
      expect(await run(INPUT)).toBe("skip");
      expect(start).not.toHaveBeenCalled();
    }
  });

  it("is busy while a turn runs or waits there, and refused when the turn can't start", async () => {
    const busy = wake({ busy: () => true });
    expect(await busy.wake(INPUT)).toBe("busy");
    expect(busy.start).not.toHaveBeenCalled();
    expect(await wake({ start: async () => { throw new Error("paused"); } }).wake(INPUT)).toBe("refused");
  });
});
