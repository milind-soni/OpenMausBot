import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTelegram, type TelegramChat } from "./telegram.ts";
import { telegramApi, telegramChunks, telegramMarkdown } from "./telegram-api.ts";
import { telegramMessage } from "./telegram-messages.ts";
import { voiceWav, MAX_VOICE_BYTES } from "./telegram-voice.ts";
import { telegramStore, type TelegramAccount } from "./telegram-store.ts";

const token = "123456789:abcdefghijklmnopqrstuvwxyz123456789";
const ok = (result: unknown) => Response.json({ ok: true, result });
const error = (status: number) => Response.json({ ok: false, error_code: status, parameters: { retry_after: 3 } }, { status });
const account = (): TelegramAccount => ({
  token, username: "TestMausBot", team: false, groups: [], offset: 10, lastUpdate: Date.now(),
  members: [{ account: "@example", person: "owner", botId: "bot", chatId: 55, threadId: "task",
    since: 1, pending: [{ id: "first", person: "owner" }] }],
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
  const rich = vi.fn((_markdown: string) => error(400));
  const offsets: number[] = [];
  const request: typeof fetch = async (url, init) => {
    const data = JSON.parse(String(init!.body));
    switch (String(url).split("/").at(-1)) {
      case "getMe": return ok({ id: 4567, is_bot: true, username: "TestMausBot" });
      case "getWebhookInfo": return ok({ url: "" });
      case "sendMessage": return send(data.text);
      case "sendRichMessage": return rich(data.rich_message.markdown);
      case "getUpdates":
        offsets.push(data.offset);
        return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      default: throw new Error("Unexpected request");
    }
  };
  const chat: TelegramChat = {
    team: false, manager: () => true, choices: () => [], allowed: () => true,
    voice: { canHear: () => false, canSpeak: () => false, hear: vi.fn(), speak: vi.fn() },
    available: () => true, bot: () => "bot", thread: () => "task", submit: vi.fn(), result,
  };
  const telegram = createTelegram(chat, disk, request);
  cleanup.push(() => { telegram.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { telegram, send, rich, sent, offsets, dir, disk, chat };
}

it("rejects invalid tokens, rate limits, conflicts and existing webhooks without exposing the token", async () => {
  const api = (request: typeof fetch) => telegramApi(token, new AbortController().signal, request);
  await expect(api(async () => error(401)).verify()).rejects.toMatchObject({ issue: "token" });
  await expect(api(async () => error(409)).poll(0)).rejects.toMatchObject({ issue: "conflict" });
  await expect(api(async () => error(429)).send(1, "test")).rejects.toMatchObject({ retryMs: 3000 });
  await expect(api(async url => { throw new Error(String(url)); }).verify()).rejects.toThrow(/^network$/);
  await expect(api(async url => String(url).endsWith("getMe")
    ? ok({ id: 4567, is_bot: true, username: "TestMausBot" }) : ok({ url: "https://example.org" })).verify()).rejects.toMatchObject({ issue: "webhook" });
});

it("rejects unsafe or oversized photo paths before downloading", async () => {
  for (const file of [{ file_path: "../secret.jpg" }, { file_path: "photos/file.jpg", file_size: 11 * 1024 * 1024 }]) {
    const request = vi.fn(async () => ok(file));
    await expect(telegramApi(token, new AbortController().signal, request).download("file")).rejects.toMatchObject({ issue: "delivery" });
    expect(request).toHaveBeenCalledTimes(1);
  }
});

it("keeps pairing ephemeral, redacts secrets and expires the challenge after five misses or ten minutes", async () => {
  vi.useFakeTimers();
  const { telegram, disk } = fixture(() => ({ state: "ended" }));
  await telegram.connect(token);
  const link = telegram.status().startUrl!;
  expect(telegram.scrub(token + " " + link)).toBe("[redacted] https://t.me/TestMausBot?start=[redacted]");
  expect(telegram.heldCount()).toBe(2);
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
  await expect.poll(() => disk.load()?.members[0]!.pending[0]?.notified).toBe(true);
  telegram.stop();
  telegram.start();
  expect(offsets).toEqual([10, 10]);
  expect(sent).toHaveLength(1);
  waiting = false;
  telegram.changed("elsewhere");
  expect(sent).toHaveLength(1);
  telegram.changed("task");
  telegram.changed("task");
  await expect.poll(() => disk.load()?.members[0]!.pending).toEqual([]);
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
  expect(disk.load()?.members[0]!.pending[0]?.sent).toBe(1);
  expect(sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(sent).toEqual(chunks);
  expect(disk.load()?.members[0]!.pending).toEqual([]);
});

it("sends a reply once as a rich message and as plain text only when Telegram refuses it", async () => {
  const reply = "## Plan\n\n| Step | Owner |\n|---|---|\n| Ship | **Maus** |\n" + "- item\n".repeat(900);
  const first = fixture(() => ({ state: "ended", text: reply }), account());
  first.rich.mockImplementation(() => ok({ message_id: 1 }));
  first.telegram.start();
  await expect.poll(() => first.disk.load()?.members[0]!.pending).toEqual([]);
  expect(first.rich.mock.calls).toEqual([[reply.trim()]]);
  expect(first.sent).toEqual([]);

  const refused = fixture(() => ({ state: "ended", text: reply }), account());
  refused.telegram.start();
  await expect.poll(() => refused.disk.load()?.members[0]!.pending).toEqual([]);
  expect(refused.rich).toHaveBeenCalledTimes(1);
  expect(refused.sent).toEqual(telegramChunks(reply.trim()));
});

it("sends HTML tags outside code as text, so Telegram neither applies nor drops them", async () => {
  const reply = "Set <your-token>, keep `<code>` and a < b.\n\n<div>\nblock\n</div>\n\n| A |\n|---|\n| <b>x</b> |\n\n```html\n<p>kept</p>\n```\n\nSee <https://t.me>.";
  expect(telegramMarkdown(reply)).toBe("Set &lt;your-token>, keep `<code>` and a < b.\n\n&lt;div>\nblock\n&lt;/div>\n\n| A |\n|---|\n| &lt;b>x&lt;/b> |\n\n```html\n<p>kept</p>\n```\n\nSee <https://t.me>.");
  expect(telegramMarkdown("**plain** reply")).toBe("**plain** reply");
  expect(telegramMarkdown("<div>\nUse `<name>` here\n</div>")).toBe("&lt;div>\nUse `<name>` here\n&lt;/div>");
  expect(telegramMarkdown("  <div>\n```\n<fenced>\n```\n</div>")).toBe("  &lt;div>\n```\n<fenced>\n```\n&lt;/div>");
  const fenced = "```html\n<name>\n```";
  expect(telegramMarkdown("<div>\n".repeat(8) + fenced)).toBe("&lt;div>\n".repeat(8) + fenced);
  expect(telegramMarkdown("<div>\n".repeat(9) + fenced)).toBeUndefined();
  const { telegram, rich, disk } = fixture(() => ({ state: "ended", text: "Use <name> here" }), account());
  rich.mockImplementation(() => ok({ message_id: 1 }));
  telegram.start();
  await expect.poll(() => disk.load()?.members[0]!.pending).toEqual([]);
  expect(rich.mock.calls).toEqual([["Use &lt;name> here"]]);

  const nested = fixture(() => ({ state: "ended", text: "<div>\n".repeat(9) + fenced }), account());
  nested.telegram.start();
  await expect.poll(() => nested.disk.load()?.members[0]!.pending).toEqual([]);
  expect(nested.rich).not.toHaveBeenCalled();
  expect(nested.sent).toEqual(["<div>\n".repeat(9) + fenced]);
});

it("retries a rate-limited rich message without sending the reply as plain text", async () => {
  vi.useFakeTimers();
  const { telegram, rich, sent, disk } = fixture(() => ({ state: "ended", text: "**done**" }), account());
  rich.mockImplementationOnce(() => error(429)).mockImplementation(() => ok({ message_id: 1 }));
  telegram.start();
  await vi.advanceTimersByTimeAsync(2999);
  expect(rich).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(rich).toHaveBeenCalledTimes(2);
  expect(sent).toEqual([]);
  expect(disk.load()?.members[0]!.pending).toEqual([]);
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

it("routes only explicit requests or replies to this bot within a group", () => {
  const message = { chat: { id: -5, type: "group" }, date: 10, from: { id: 55, is_bot: false } };
  const read = (fields: object) => telegramMessage({ update_id: 12, message: { ...message, ...fields } }, "TestMausBot", 4567);
  const reply = { reply_to_message: { from: { id: 4567, is_bot: true } } };
  expect(read({ text: "/ask@testmausbot what time?" })?.input).toBe("what time?");
  expect(read({ text: "@TestMausBot hi" })?.input).toBe("hi");
  expect(read({ ...reply, text: "continue" })?.input).toBe("continue");
  expect(read({ ...reply, text: "/ask@OtherBot hello" })).toBeUndefined();
  for (const fields of [{ text: "ordinary chat" }, { text: "@TestMausBotOther hello" }, { sender_chat: {} },
    { from: { id: 55, is_bot: true } }, { via_bot: {} }, { is_topic_message: true },
    { text: "hello", reply_to_message: { from: { id: 124, is_bot: true } } }]) {
    expect(read({ text: "@TestMausBot hi", ...fields })).toBeUndefined();
  }
});

it("rejects malformed and oversized voice notes before decoding", async () => {
  const signal = new AbortController().signal;
  await expect(voiceWav(Buffer.from("OggS"), signal)).rejects.toThrow("Invalid");
  await expect(voiceWav(Buffer.alloc(MAX_VOICE_BYTES + 1), signal)).rejects.toThrow("Invalid");
});

it("isolates blocked destinations and drops delayed group answers after access is revoked", async () => {
  const saved = account();
  saved.groups.push({ chatId: -7, key: "k", title: "Group", since: 1, botId: "bot", threadId: "shared",
    pending: [{ id: "second", person: "owner" }, { id: "third", person: "owner" }] });
  const { telegram, chat, sent, send, disk } = fixture((_, threadId, id) => id === "third"
    ? { state: "working" } : { state: "ended", text: threadId }, saved);
  send.mockImplementationOnce(() => error(403));
  telegram.start();
  await expect.poll(() => telegram.status().issue).toBe("blocked");
  expect(sent).toEqual(["shared"]);
  chat.allowed = () => false;
  chat.result = () => ({ state: "ended", text: "private" });
  telegram.changed("shared");
  expect(disk.load()?.groups[0]!.pending).toEqual([]);
  expect(sent).toEqual(["shared"]);
});

it("removes a departing team member and their pending work from encrypted storage", () => {
  const saved = account();
  saved.team = true;
  const { telegram, disk, chat } = fixture(() => ({ state: "working" }), saved);
  chat.team = true;
  telegram.start();
  telegram.forgetPerson("owner");
  expect(disk.load()?.members).toEqual([]);
  expect(telegram.pending()).toBe(false);
});
