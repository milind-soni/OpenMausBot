import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostTimeout } from "./testing/host-timeout.ts";
import { createTelegram, type TelegramChat } from "./telegram.ts";
import { telegramApi, telegramChunks } from "./telegram-api.ts";
import { telegramStore, type TelegramAccount } from "./telegram-store.ts";

// Vitest 4.1's fake timers do not reach node:timers/promises.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => resolve(value), ms);
    options?.signal?.addEventListener("abort", () => { globalThis.clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
  }),
}));

const token = "123456789:abcdefghijklmnopqrstuvwxyz123456789";
const ok = (result: unknown) => Response.json({ ok: true, result });
const answered = (status: number, retry_after?: number) =>
  Response.json({ ok: false, error_code: status, parameters: { retry_after } }, { status });
const failed = (code: string, syscall: string) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(`${syscall} ${code}`), { code, syscall }) });
const refused = () => { throw failed("ECONNREFUSED", "connect"); };
const noName = () => { throw failed("ENOTFOUND", "getaddrinfo"); };
const cutOff = () => { throw failed("ECONNRESET", "read"); };
const timedOut = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };

type Send = { at: number; chat: number; text: string; token: string };

const cleanup: Array<() => void> = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

function fixture({ chats = 1, text = "done", result = { state: "ended", text } as ReturnType<TelegramChat["result"]> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-telegram-link-"));
  const disk = telegramStore(dir);
  const pending = (id: number) => [{ id: `ask-${id}`, person: "owner" }];
  const saved: TelegramAccount = {
    token, username: "TestMausBot", team: false, offset: 10, lastUpdate: Date.now(),
    members: [{ account: "@example", person: "owner", botId: "bot", chatId: 55, threadId: "task-0", since: 1, pending: pending(0) }],
    groups: Array.from({ length: chats - 1 }, (_, i) => ({ chatId: -1 - i, key: `g${i}`, title: "Group", since: 1, botId: "bot",
      threadId: `task-${i + 1}`, pending: pending(i + 1) })),
  };
  disk.save(saved);
  const began = Date.now();
  const sends: Send[] = [];
  const polls: Array<{ at: number; hold: number }> = [];
  let sending = 0;
  const holds = (body: { timeout: number }, signal: AbortSignal) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(ok([])), body.timeout * 1000);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
  });
  const link = {
    send: (_send: Send): Response | Promise<Response> => ok(true),
    poll: undefined as ((hold: number) => Response | Promise<Response>) | undefined,
    mostSendingAtOnce: 0,
  };
  const request: typeof fetch = async (url, init) => {
    const [bot, method] = String(url).split("/").slice(-2);
    const body = JSON.parse(String(init!.body));
    switch (method) {
      case "getMe": return ok({ id: 4567, is_bot: true, username: "TestMausBot" });
      case "getWebhookInfo": return ok({ url: "" });
      case "sendRichMessage": return answered(400);
      case "sendMessage": {
        const send = { at: Date.now() - began, chat: body.chat_id, text: body.text, token: bot!.slice(3) };
        sends.push(send);
        link.mostSendingAtOnce = Math.max(link.mostSendingAtOnce, ++sending);
        try { return await link.send(send); } finally { sending--; }
      }
      case "getUpdates":
        polls.push({ at: Date.now() - began, hold: body.timeout });
        return link.poll ? link.poll(body.timeout) : holds(body, init!.signal!);
      default: throw new Error("Unexpected request");
    }
  };
  const chat: TelegramChat = {
    team: false, manager: () => true, choices: () => [], allowed: () => true,
    voice: { canHear: () => false, canSpeak: () => false, hear: vi.fn(), speak: vi.fn() },
    available: () => true, bot: () => "bot", thread: () => "task-0", submit: vi.fn(),
    result: () => result,
  };
  const telegram = createTelegram(chat, disk, request);
  cleanup.push(() => { telegram.stop(); rmSync(dir, { recursive: true, force: true }); });
  const at = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms - (Date.now() - began)); };
  const sentAt = () => sends.map(send => send.at);
  const down = () => { link.send = refused; link.poll = refused; };
  const back = () => { link.send = () => ok(true); link.poll = undefined; };
  const waiting = () => { const state = disk.load()!; return [...state.members, ...state.groups].filter(route => route.pending.length).length; };
  return { telegram, link, sends, polls, at, sentAt, down, back, waiting };
}

async function serve(answer: (socket: Socket) => void) {
  const server = createServer(socket => { socket.on("error", () => {}); answer(socket); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return { port, close };
}

it("tells a request that never left from one that may have arrived, by the errors fetch really gives", async () => {
  vi.useRealTimers();
  const sendTo = (port: number, host = "127.0.0.1") => telegramApi(token, new AbortController().signal,
    (_url, init) => fetch(`http://${host}:${port}/`, init)).send(1, "hello");
  const gone = await serve(() => {});
  await gone.close();
  await expect(sendTo(gone.port)).rejects.toMatchObject({ issue: "network", noAnswer: "neverSent" });
  const reset = await serve(socket => socket.once("data", () => socket.resetAndDestroy()));
  await expect(sendTo(reset.port)).rejects.toMatchObject({ issue: "network", noAnswer: "brokeOff" });
  const closed = await serve(socket => socket.once("data", () => socket.end()));
  await expect(sendTo(closed.port)).rejects.toMatchObject({ issue: "network", noAnswer: "brokeOff" });
  const halfAnswer = await serve(socket => socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 50\r\n\r\n{")));
  await expect(sendTo(halfAnswer.port)).rejects.toMatchObject({ issue: "network", noAnswer: undefined });
  await Promise.all([reset, closed, halfAnswer].map(server => server.close()));
}, hostTimeout(20_000));

it("calls a failure certain only when every address failed to connect, and never shows its cause", async () => {
  const failing = async (error: unknown) => {
    const thrown: unknown = await telegramApi(token, new AbortController().signal, async () => { throw error; }).send(1, "hello").catch((e: unknown) => e);
    expect(thrown).toMatchObject({ message: "network" });
    expect((thrown as Error).cause).toBeUndefined();
    return (thrown as { noAnswer?: string }).noAnswer;
  };
  const cause = (code: string, syscall?: string) => Object.assign(new Error(token), { code, syscall });
  const every = (...errors: Error[]) => new TypeError("fetch failed", { cause: Object.assign(new AggregateError(errors), { code: "ECONNREFUSED" }) });
  expect(await failing(every(cause("ECONNREFUSED", "connect"), cause("ENETUNREACH", "connect")))).toBe("neverSent");
  expect(await failing(new TypeError("fetch failed", { cause: cause("EAI_AGAIN", "getaddrinfo") }))).toBe("neverSent");
  expect(await failing(new TypeError("fetch failed", { cause: cause("UND_ERR_CONNECT_TIMEOUT") }))).toBe("neverSent");
  expect(await failing(every(cause("ECONNREFUSED", "connect"), cause("ECONNRESET", "read")))).toBe("brokeOff");
  expect(await failing(new TypeError("fetch failed", { cause: cause("EHOSTUNREACH", "read") }))).toBe("brokeOff");
  expect(await failing(new TypeError("fetch failed"))).toBe("brokeOff");
  expect(await failing(new DOMException("timeout", "TimeoutError"))).toBe("timedOut");
});

it("repeats a send that never left after 2, 4, 8 and 16 seconds, then every 30", async () => {
  const { telegram, link, at, sentAt } = fixture();
  link.send = noName;
  telegram.start();
  await at(120_000);
  expect(sentAt()).toEqual([0, 2_000, 6_000, 14_000, 30_000, 60_000, 90_000, 120_000]);
});

it("delivers the answer two seconds after one refused send", async () => {
  const { telegram, link, at, sentAt, waiting } = fixture();
  link.send = refused;
  telegram.start();
  await at(1_000);
  link.send = () => ok(true);
  await at(60_000);
  expect(sentAt()).toEqual([0, 2_000]);
  expect(waiting()).toBe(0);
});

it.each([["timed out", timedOut], ["broke off", cutOff]])("repeats a send that %s once quickly and then every 30 seconds", async (_name, outcome) => {
  const { telegram, link, at, sentAt } = fixture();
  link.send = outcome;
  telegram.start();
  await at(100_000);
  expect(sentAt()).toEqual([0, 2_000, 32_000, 62_000, 92_000]);
});

it("does not grant another quick repeat when polls succeed or sends in between never left", async () => {
  const { telegram, link, at, sentAt } = fixture();
  link.send = timedOut;
  link.poll = refused;
  telegram.start();
  await at(2_500);
  expect(sentAt()).toEqual([0, 2_000]);
  link.poll = undefined;
  await at(31_999);
  expect(sentAt()).toEqual([0, 2_000]);
  link.send = refused;
  await at(33_000);
  link.send = timedOut;
  await at(63_999);
  expect(sentAt()).toEqual([0, 2_000, 32_000, 34_000]);
  await at(64_000);
  expect(sentAt()).toHaveLength(5);
});

it("allows a quick repeat again for the next message once one was confirmed", async () => {
  const text = "a".repeat(4096) + "b".repeat(4096);
  const { telegram, link, sends, at } = fixture({ text });
  const outcomes = [timedOut, () => ok(true), timedOut, () => ok(true)];
  link.send = () => outcomes.shift()!();
  telegram.start();
  await at(10_000);
  expect(sends.map(send => [send.at, send.text[0]])).toEqual([[0, "a"], [2_000, "a"], [2_000, "b"], [4_000, "b"]]);
});

it.each([400, 500, 502])("repeats a send Telegram answered with %i after 30 seconds, also when a poll succeeds", async status => {
  const { telegram, link, at, sentAt } = fixture();
  link.send = () => answered(status);
  link.poll = refused;
  telegram.start();
  await at(500);
  link.poll = undefined;
  await at(29_999);
  expect(new Set(sentAt())).toEqual(new Set([0]));
  await at(30_000);
  expect(new Set(sentAt())).toEqual(new Set([0, 30_000]));
});

it("does not repeat a send that Telegram answered with an unreadable body before 30 seconds", async () => {
  const { telegram, link, at, sentAt } = fixture();
  link.send = () => new Response("<html>", { status: 200 });
  telegram.start();
  await at(29_999);
  expect(sentAt()).toEqual([0]);
});

it("waits exactly as long as Telegram asks, also when a poll succeeds after a drop", async () => {
  const { telegram, link, polls, at, sentAt } = fixture();
  link.send = () => answered(429, 45);
  link.poll = refused;
  telegram.start();
  await at(500);
  link.poll = undefined;
  link.send = () => ok(true);
  await at(44_999);
  expect(polls.some(poll => poll.at === 1_000 && poll.hold === 0)).toBe(true);
  expect(sentAt()).toEqual([0]);
  await at(45_000);
  expect(sentAt()).toEqual([0, 45_000]);
});

it("sends waiting answers one after another as soon as a poll succeeds", async () => {
  const chats = 6;
  const { telegram, link, sends, at, down, back, waiting } = fixture({ chats });
  down();
  telegram.start();
  await at(17_000);
  const before = sends.length;
  back();
  link.send = () => new Promise(resolve => setTimeout(() => resolve(ok(true)), 40));
  link.mostSendingAtOnce = 0;
  await at(24_000);
  const released = sends.slice(before);
  expect(released.map(send => send.chat)).toEqual([55, -1, -2, -3, -4, -5]);
  const gaps = released.slice(1).map((send, i) => send.at - released[i]!.at);
  expect(Math.min(...gaps)).toBeGreaterThan(40);
  expect(link.mostSendingAtOnce).toBe(1);
  expect(waiting()).toBe(0);
});

it("keeps waiting chats apart when their own repeats come due", async () => {
  const chats = 6;
  const { telegram, link, sends, at } = fixture({ chats });
  link.send = refused;
  telegram.start();
  await at(100_000);
  const later = sends.slice(chats).map(send => send.at);
  expect(later.length).toBeGreaterThan(chats * 5);
  expect(new Set(later).size).toBe(later.length);
});

it("never lets a later part or a later answer overtake one that is still being repeated", async () => {
  const text = "a".repeat(4096) + "b".repeat(4096) + "c".repeat(10);
  const { telegram, link, sends, at, back } = fixture({ text });
  const delivered: string[] = [];
  let left = 1;
  link.send = send => { if (!left--) { left = 0; return refused(); } delivered.push(send.text); return ok(true); };
  link.poll = refused;
  telegram.start();
  await at(16_000);
  for (let i = 0; i < 5; i++) telegram.changed();
  expect(delivered).toEqual([telegramChunks(text)[0]]);
  expect(new Set(sends.slice(1).map(send => send.text[0]))).toEqual(new Set(["b"]));
  back();
  link.send = send => { delivered.push(send.text); return ok(true); };
  await at(40_000);
  expect(delivered).toEqual(telegramChunks(text));
});

it("looks again within 5 seconds for the first minute without an answer and then once a minute", async () => {
  const { telegram, polls, at, down, back } = fixture();
  down();
  telegram.start();
  await at(600_000);
  const waits = polls.slice(1).map((poll, i) => poll.at - polls[i]!.at);
  expect(waits.slice(0, 14)).toEqual([1_000, 2_000, 4_000, ...Array(11).fill(5_000)]);
  expect(waits.slice(14).every(wait => wait === 60_000)).toBe(true);
  expect(polls).toHaveLength(23);
  back();
  polls.length = 0;
  await at(700_000);
  expect(polls.map(poll => poll.hold).slice(0, 2)).toEqual([0, 30]);
});

it("still goes quiet when short polls are answered and every held one is cut", async () => {
  const { telegram, link, polls, at } = fixture();
  link.poll = hold => hold ? cutOff() : ok([]);
  telegram.start();
  await at(600_000);
  expect(polls.length).toBeLessThan(60);
  expect(polls.filter(poll => poll.at >= 300_000).length).toBeLessThanOrEqual(12);
});

it("starts again with short waits when the link drops a second time after a held poll", async () => {
  const { telegram, polls, at, down, back } = fixture();
  down();
  telegram.start();
  await at(200_000);
  back();
  await at(300_000);
  down();
  polls.length = 0;
  await at(400_000);
  const waits = polls.slice(1).map((poll, i) => poll.at - polls[i]!.at);
  expect(waits.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
});

it.each([
  ["a timeout", timedOut], ["a 502", () => answered(502)], ["an unreadable body", () => new Response("<html>", { status: 502 })],
])("backs off to a minute between polls as before after %s", async (_name, outcome) => {
  const { telegram, link, polls, at } = fixture();
  link.poll = outcome;
  telegram.start();
  await at(130_000);
  expect(polls.map(poll => poll.at)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000, 63_000, 123_000]);
});

it("waits as long as Telegram asks between polls and stops polling on a conflict or a refused token", async () => {
  const limited = fixture();
  limited.link.poll = () => answered(429, 20);
  limited.telegram.start();
  await limited.at(41_000);
  expect(limited.polls).toEqual([0, 20_000, 40_000].map(at => ({ at, hold: 30 })));
  for (const status of [409, 401]) {
    const { telegram, link, polls, at } = fixture();
    link.poll = () => answered(status);
    telegram.start();
    await at(600_000);
    expect(polls).toHaveLength(1);
  }
});

it("asks little of a computer that stays offline, with one chat waiting and with six", async () => {
  for (const chats of [1, 6]) {
    const { telegram, sends, polls, at, down } = fixture({ chats });
    down();
    telegram.start();
    await at(600_000);
    expect(polls).toHaveLength(23);
    expect(sends.length).toBeLessThanOrEqual(24 * chats);
    expect(sends.filter(send => send.at >= 300_000).length).toBeLessThanOrEqual(11 * chats);
  }
});

it.each([
  ["stop", (telegram: ReturnType<typeof createTelegram>) => telegram.stop()],
  ["disconnect", (telegram: ReturnType<typeof createTelegram>) => telegram.disconnect()],
])("ends pending quick repeats at once on %s", async (_name, end) => {
  for (const outcome of [refused, timedOut]) {
    const { telegram, link, sends, polls, at, back } = fixture({ chats: 3 });
    link.send = outcome;
    link.poll = refused;
    telegram.start();
    await at(500);
    const before = [sends.length, polls.length];
    end(telegram);
    back();
    await at(120_000);
    expect([sends.length, polls.length]).toEqual(before);
  }
});

it("ends a release that is under way on disconnect", async () => {
  const { telegram, sends, at, down, back } = fixture({ chats: 6 });
  down();
  telegram.start();
  await at(17_000);
  back();
  const before = sends.length;
  while (sends.length < before + 2) await vi.advanceTimersByTimeAsync(10);
  telegram.disconnect();
  await at(120_000);
  expect(sends).toHaveLength(before + 2);
});

it("lets a waiting answer try a revoked token at most once more", async () => {
  const { telegram, link, sends, at } = fixture();
  link.send = refused;
  link.poll = () => answered(401);
  telegram.start();
  await at(500);
  link.send = () => answered(401);
  await at(120_000);
  expect(sends).toHaveLength(2);
  expect(telegram.status().issue).toBe("token");
});

it("sends nothing with the old token after another one was connected", async () => {
  const { telegram, sends, at, down, back } = fixture();
  down();
  telegram.start();
  await at(500);
  telegram.disconnect();
  back();
  const other = "987654321:abcdefghijklmnopqrstuvwxyz987654321";
  await telegram.connect(other);
  await at(120_000);
  expect(sends.map(send => send.token)).toEqual([token]);
  expect(telegram.status().state).toBe("pairing");
});

it("shows no delivery problem any more once the notice that the bot needs an answer went out", async () => {
  const { telegram, link, sends, at } = fixture({ result: { state: "waiting" } });
  link.send = refused;
  telegram.start();
  await at(1_000);
  expect(telegram.status().issue).toBe("delivery");
  link.send = () => ok(true);
  await at(60_000);
  expect(sends.map(send => send.text)).toEqual([expect.stringMatching(/needs your input/), expect.stringMatching(/needs your input/)]);
  expect(telegram.status().issue).toBeUndefined();
});
