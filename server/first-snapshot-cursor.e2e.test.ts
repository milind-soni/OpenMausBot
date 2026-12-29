// Real server: a snapshot read before the live events stream opens, and the stream resumed from the snapshot's cursor.
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { openSse } from "./testing/sse.ts";

it("gives the snapshot's cursor, and a stream opened from it carries what changed after the snapshot", async () => {
  const fixture = await launchVerificationServer({ ...process.env });
  const { url } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Maus", "--url", url]) as { bot: { id: string } };
    const snapshot = await api("GET", "/api/bots?messages=200&tail=20");
    expect(snapshot.cursor).toMatch(/^[\w-]+:\d+$/);
    expect(Object.keys(snapshot)[0], "the page opens its live events before the rest has arrived").toBe("cursor");
    await api("POST", `/api/bots/${bot.id}/tasks`, { title: "After the snapshot" });
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Sent before the stream opened" });

    const resumed = await openSse(`${url}/api/events?frames=thread&since=${encodeURIComponent(snapshot.cursor)}`, { origin: url });
    try {
      expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
      const replayed = await resumed.until((frame) => frame.kind === "bot" && frame.bot.id === bot.id
        && frame.bot.tasks?.some((task: any) => task.title === "After the snapshot"));
      expect(replayed).toBeTruthy();
      const sent = await resumed.until((frame) => frame.kind === "message" && frame.message.text === "Sent before the stream opened");
      expect(sent.message.role).toBe("user");
    } finally { resumed.close(); }

    await expect.poll(async () => {
      const fresh = await api("GET", "/api/bots?messages=0");
      const atNow = await openSse(`${url}/api/events?frames=thread&since=${encodeURIComponent(fresh.cursor)}`, { origin: url });
      try {
        const { resumed, cursor } = await atNow.until((frame) => frame.kind === "hello");
        return { resumed, missed: cursor !== fresh.cursor };
      } finally { atNow.close(); }
    }, { message: "once the bot has answered, nothing happens between a snapshot and its stream", timeout: 30_000 }).toEqual({ resumed: true, missed: false });
  } finally {
    await fixture.close();
  }
}, 120_000);
