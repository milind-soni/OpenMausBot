// Real server and the repository's fake Claude: a stream that dropped while several replies were written, cut again
// after every frame of its replay.
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { sseFrames } from "./headless/events.ts";

const texts = (frames: any[]) => {
  const by: Record<string, string> = {};
  for (const { event } of frames) if (event?.type === "content.delta") by[event.itemId] = (by[event.itemId] ?? "") + event.delta;
  return by;
};

it.each([["a client that asks for merged replays", "&replay=merged"], ["an older client", ""]])("gives a stream cut after every replayed frame each word once: %s", async (_name, query) => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_STREAM_CADENCE: "2:20" });
  const { url } = fixture.info;
  const connect = async (since: string) => {
    const stop = new AbortController();
    const response = await fetch(`${url}/api/events?screens=off&frames=thread${query}&since=${encodeURIComponent(since)}`, { headers: { origin: url }, signal: stop.signal });
    const events = sseFrames(response.body as unknown as AsyncIterable<Uint8Array>);
    const hello = JSON.parse((await events.next()).value!.data);
    return { hello, events, close: () => stop.abort() };
  };
  try {
    const bots: string[] = [];
    for (const name of ["Ada", "Bo", "Cy"]) bots.push(((await runControlOmb(["new-bot", "--name", name, "--url", url])) as any).bot.id);
    const start = ((await (await fetch(`${url}/api/bots?messages=0`)).json()) as { cursor: string }).cursor;

    const steady = await connect(start);
    const live: any[] = [];
    await Promise.all(bots.map((bot) => runControlOmb(["send", "--bot", bot, "--text", "Write a line about the harbour.", "--url", url])));
    for (let ended = 0; ended < bots.length;) {
      const frame = JSON.parse((await steady.events.next()).value!.data);
      live.push(frame);
      if (frame.event?.type === "turn.completed") ended += 1;
    }
    steady.close();
    const last = Math.max(...live.map((frame) => frame.seq ?? 0));

    const got: any[] = [];
    for (let cursor = start, cuts = 0; (got.at(-1)?.seq ?? 0) < last; cuts++) {
      expect(cuts).toBeLessThanOrEqual(live.length);
      const cut = await connect(cursor);
      expect(cut.hello.resumed).toBe(true);
      for (let frame; !frame;) {
        const { id, data } = (await cut.events.next()).value!;
        if (!id) continue;
        cursor = id;
        got.push(frame = JSON.parse(data));
      }
      cut.close();
    }
    expect(Object.keys(texts(live))).toHaveLength(bots.length);
    expect(texts(got)).toEqual(texts(live));
    const deltas = (frames: any[]) => frames.filter((frame) => frame.event?.type === "content.delta").length;
    if (query) expect(deltas(got)).toBeLessThan(deltas(live));
    else expect(got).toEqual(live.filter((frame) => frame.seq !== undefined));
  } finally {
    await fixture.close();
  }
}, 120_000);
