import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";

it("starts a burst of bots in turns, stops the ones a person stops at once, and leaves none of them stuck", async () => {
  const fixture = await launchVerificationServer();
  const { url } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    const value = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
    return value;
  };
  const replies = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[])
    .filter((message) => message.role === "bot" && message.kind === "text").length;
  const allIdle = async (ids: Set<string>) => ((await api("GET", "/api/bots?messages=0")).bots as any[])
    .filter((bot) => ids.has(bot.id)).every((bot) => bot.busy !== true);
  try {
    const bots: any[] = [];
    for (let n = 0; n < 8; n += 1) bots.push((await api("POST", "/api/bots", { name: `Burst ${n}` })).bot);
    const ids = new Set<string>(bots.map((bot) => bot.id));
    const stopped = bots.filter((_, n) => n % 2 === 1);
    const send = (bot: any, text: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });

    // Node (24.22, libuv 1.52.1) accepts one new connection per pass of the event loop: open them first, so the burst arrives together.
    await Promise.all(bots.map(() => api("GET", "/api/health")));
    await Promise.all(bots.map(async (bot) => {
      await send(bot, "Say hello.");
      if (stopped.includes(bot)) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    }));
    await expect.poll(() => allIdle(ids), { timeout: 30_000 }).toBe(true);
    for (const bot of bots) if (!stopped.includes(bot)) expect(await replies(bot.threadId)).toBeGreaterThan(0);

    expect((await api("GET", "/api/diagnostics/performance")).text, "some of them waited behind the others").toContain("otherStarts p50");

    const before = new Map<any, number>();
    for (const bot of stopped) before.set(bot, await replies(bot.threadId));
    await Promise.all(stopped.map((bot) => send(bot, "Say hello again.")));
    for (const bot of stopped) await expect.poll(() => replies(bot.threadId), { timeout: 30_000 }).toBeGreaterThan(before.get(bot)!);
    await expect.poll(() => allIdle(ids), { timeout: 30_000 }).toBe(true);
  } finally {
    await fixture.close();
  }
}, 120_000);
