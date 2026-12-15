import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTelegram, type TelegramChat } from "./telegram.ts";
import { telegramApi, telegramChunks } from "./telegram-api.ts";
import { telegramStore, type TelegramAccount } from "./telegram-store.ts";

const token = "123456789:abcdefghijklmnopqrstuvwxyz123456789";
const ok = (result: unknown) => Response.json({ ok: true, result });
const error = (status: number) => Response.json({ ok: false, error_code: status, parameters: { retry_after: 3 } }, { status });
const account = (): TelegramAccount => ({
  token, username: "TestMausBot", account: "@example", botId: "bot", chatId: 55, threadId: "task",
  since: 1, offset: 10, lastUpdate: Date.now(), pending: [{ id: "first" }],
});
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

function fixture(result: TelegramChat["result"], saved?: TelegramAccount) {
  const dir = mkdtempSync(join(tmpdir(), "omb-telegram-"));
  const disk = telegramStore(dir);
  if (saved) disk.save(saved);
  const sent: string[] = [];
  const send = vi.fn((text: string) => { sent.push(text); return ok(true); });
  const offsets: number[] = [];
  const request: typeof fetch = async (url, init) => {
    const data = JSON.parse(String(init!.body));
    switch (String(url).split("/").at(-1)) {
      case "getMe": return ok({ is_bot: true, username: "TestMausBot" });
      case "getWebhookInfo": return ok({ url: "" });
      case "sendMessage": return send(data.text);
      case "getUpdates":
        offsets.push(data.offset);
        return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      default: throw new Error("Unexpected request");
    }
  };
  const chat: TelegramChat = {
    available: () => true, bot: () => "bot", thread: () => "task", submit: vi.fn(), result,
  };
  const telegram = createTelegram(chat, disk, request);
  cleanup.push(() => { telegram.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { telegram, send, sent, offsets, dir, disk, chat };
}

it("rejects invalid tokens, rate limits, conflicts and existing webhooks without exposing the token", async () => {
  const api = (request: typeof fetch) => telegramApi(token, new AbortController().signal, request);
  await expect(api(async () => error(401)).verify()).rejects.toMatchObject({ issue: "token" });
  await expect(api(async () => error(409)).poll(0)).rejects.toMatchObject({ issue: "conflict" });
  await expect(api(async () => error(429)).send(1, "test")).rejects.toMatchObject({ retryMs: 3000 });
  await expect(api(async url => { throw new Error(String(url)); }).verify()).rejects.toThrow(/^network$/);
  await expect(api(async url => String(url).endsWith("getMe")
    ? ok({ is_bot: true, username: "TestMausBot" }) : ok({ url: "https://example.org" })).verify()).rejects.toMatchObject({ issue: "webhook" });
});

it("rejects unsafe or oversized photo paths before downloading", async () => {
  for (const file of [{ file_path: "../secret.jpg" }, { file_path: "photos/file.jpg", file_size: 11 * 1024 * 1024 }]) {
    const request = vi.fn(async () => ok(file));
    await expect(telegramApi(token, new AbortController().signal, request).photo("file")).rejects.toMatchObject({ issue: "delivery" });
    expect(request).toHaveBeenCalledTimes(1);
  }
});

it("keeps pairing ephemeral, redacts secrets and expires the challenge after five misses or ten minutes", async () => {
  vi.useFakeTimers();
  const { telegram, disk } = fixture(() => ({ state: "ended" }));
  await telegram.connect(token);
  const link = telegram.status().startUrl!;
  expect(telegram.scrub(token + " " + link)).toBe("[redacted] https://t.me/TestMausBot?start=[redacted]");
  expect(disk.load()).toBeUndefined();
  for (let n = 0; n < 5; n++) await expect(telegram.pair("000000")).rejects.toMatchObject({ issue: n === 4 ? "expired" : "code" });
  expect(telegram.status()).toEqual({ state: "off", issue: "expired" });
  await telegram.connect(token);
  expect(telegram.status().startUrl).not.toBe(link);
  await vi.advanceTimersByTimeAsync(600_001);
  expect(telegram.status()).toEqual({ state: "off", issue: "expired" });
});

it("resumes waiting work after restart and sends the completed reply once", async () => {
  let waiting = true;
  const { telegram, disk, sent, offsets, dir } = fixture(() => waiting ? { state: "waiting" } : { state: "ended", text: "done" }, account());
  telegram.start();
  await expect.poll(() => disk.load()?.pending[0]?.notified).toBe(true);
  telegram.stop();
  telegram.start();
  expect(offsets).toEqual([10, 10]);
  expect(sent).toHaveLength(1);
  waiting = false;
  telegram.changed("elsewhere");
  expect(sent).toHaveLength(1);
  telegram.changed("task");
  telegram.changed("task");
  await expect.poll(() => disk.load()?.pending).toEqual([]);
  expect(sent.slice(1)).toEqual(["done"]);
  for (const name of ["telegram-key", "telegram.json.enc"]) {
    const file = join(dir, name);
    expect(readFileSync(file).includes(token)).toBe(false);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  }
});

it("honours retry_after without sending successful chunks again or splitting emoji", async () => {
  vi.useFakeTimers();
  const reply = "x".repeat(4095) + "🧀" + "hello\n".repeat(1000) + "end";
  const chunks = telegramChunks(reply);
  expect(chunks.join("")).toBe(reply);
  expect(chunks[1]!.startsWith("🧀")).toBe(true);
  expect(chunks.every(part => part.length <= 4096)).toBe(true);
  const { telegram, sent, disk, send } = fixture(() => ({ state: "ended", text: reply }), account());
  send.mockImplementationOnce(text => { sent.push(text); return ok(true); }).mockImplementationOnce(() => error(429));
  telegram.start();
  await vi.advanceTimersByTimeAsync(2999);
  expect(disk.load()?.pending[0]?.sent).toBe(1);
  expect(sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(sent).toEqual(chunks);
  expect(disk.load()?.pending).toEqual([]);
});

it("gives interrupted requests time to settle and accepts a lower offset after a long idle period", async () => {
  vi.useFakeTimers();
  const { telegram, offsets, sent } = fixture(() => ({ state: "unsettled" }), { ...account(), lastUpdate: Date.now() - 8 * 86400_000 });
  telegram.start();
  expect(offsets).toEqual([0]);
  await vi.advanceTimersByTimeAsync(7999);
  expect(sent).toEqual([]);
  await vi.advanceTimersByTimeAsync(2);
  expect(sent[0]).toContain("No answer");
  expect(telegram.pending()).toBe(false);
});

it("stops pending deliveries and removes saved credentials on disconnect", async () => {
  vi.useFakeTimers();
  const { telegram, send, disk } = fixture(() => ({ state: "ended", text: "done" }), account());
  send.mockImplementationOnce(() => error(429));
  telegram.start();
  await vi.advanceTimersByTimeAsync(1);
  telegram.disconnect();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(disk.load()).toBeUndefined();
  expect(telegram.status()).toEqual({ state: "off", issue: undefined });
});
