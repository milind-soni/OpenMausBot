import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkDataFormat, stampDataFormat } from "./data-format.ts";
import { createTelegram, type TelegramChat } from "./telegram.ts";
import { telegramApi, telegramChunks, telegramMarkdown } from "./telegram-api.ts";
import { telegramFormat } from "./telegram-format.ts";
import { ownsBusyReply } from "./host/direct-request-result.ts";
import { telegramReply } from "./host/telegram-reply.ts";
import type { Message } from "./store.ts";
import { telegramMessage } from "./telegram-messages.ts";
import { telegramVoice, voiceWav, MAX_VOICE_BYTES } from "./telegram-voice.ts";
import { oggSilence, readPages, writePage } from "./testing/ogg-pages.ts";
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
  const parts: Array<{ text: string; entities?: unknown }> = [];
  const typing: Array<{ chat_id: number; message_thread_id?: number }> = [];
  const drafts: Array<{ chat_id: number; draft_id: number; text: string; entities?: unknown }> = [];
  const sendDraft = vi.fn(() => ok(true));
  const send = vi.fn((text: string) => { sent.push(text); return ok(true); });
  const rich = vi.fn((_markdown: string) => error(400));
  const offsets: number[] = [];
  const updates: unknown[] = [];
  const request: typeof fetch = async (url, init) => {
    const data = JSON.parse(String(init!.body));
    switch (String(url).split("/").at(-1)) {
      case "getMe": return ok({ id: 4567, is_bot: true, username: "TestMausBot" });
      case "getWebhookInfo": return ok({ url: "" });
      case "sendMessage": parts.push(data); return send(data.text);
      case "sendChatAction": typing.push(data); return ok(true);
      case "sendMessageDraft": drafts.push(data); return sendDraft();
      case "sendRichMessage": return rich(data.rich_message.markdown);
      case "getUpdates":
        offsets.push(data.offset);
        if (updates.length) return ok(updates.splice(0, data.limit));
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
  return { telegram, send, rich, sent, offsets, dir, disk, chat, typing, drafts, parts, sendDraft, updates };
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

it.each(["private", "group"])("keeps new %s queues readable by the previous release", async type => {
  const limit = 8;
  const saved = account();
  saved.members[0]!.pending = [];
  const direct = type === "private";
  if (!direct) saved.groups.push({ chatId: -55, key: "group", title: "Group", since: 1, botId: "bot", pending: [] });
  const { telegram, chat, disk, updates, sent } = fixture(() => ({ state: "working" }), saved);
  for (let i = 0; i < limit + 2; i++) {
    const input = i === limit + 1 ? "/status" : `task ${i}`;
    updates.push({ update_id: 10 + i, message: { date: 2, chat: { type, id: direct ? 55 : -55 },
      from: { id: 55, is_bot: false }, text: direct ? input : `@TestMausBot ${input}` } });
  }
  telegram.start();
  await expect.poll(() => sent.length, { timeout: 10000 }).toBe(2);
  expect(sent[0]).toContain("queue is full");
  expect(sent[1]).toContain(direct ? "Pending requests: 8." : "MausBot is working");
  const calls = vi.mocked(chat.submit).mock.calls;
  expect(calls.map(call => call[3])).toEqual(Array.from({ length: limit }, (_, i) => `task ${i}`));
  const ids = calls.map(call => call[2]);
  expect(new Set(ids).size).toBe(limit);
  telegram.stop();
  const result = vi.spyOn(chat, "result");
  telegram.start();
  await expect.poll(() => result.mock.calls[0]?.[3].map(item => item.id)).toEqual(ids);
  const restored = disk.load()!;
  const route = direct ? restored.members[0]! : restored.groups[0]!;
  expect(route.pending.map(item => item.id)).toEqual(ids);
  expect(chat.submit).toHaveBeenCalledTimes(limit);
});

it("preserves the previous account if a longer queue would be written before format 4", () => {
  const { dir, disk } = fixture(() => ({ state: "working" }), account());
  stampDataFormat(dir, "reader");
  const saved = account();
  saved.members[0]!.pending = Array.from({ length: 9 }, (_, i) => ({ id: `dm-${i}`, person: "owner" }));
  expect(() => disk.save(saved)).toThrow("require data format 4");
  expect(disk.load()?.members[0]!.pending).toEqual([{ id: "first", person: "owner" }]);
});

it("drains a format 4 private queue across restarts without admitting more work or replaying requests", async () => {
  const saved = account();
  const pending = Array.from({ length: 20 }, (_, i) => ({ id: `dm-${i}`, person: "owner" }));
  saved.members[0]!.pending = pending;
  const { dir, disk, telegram, chat, updates, sent } = fixture((_bot, _thread, id) =>
    id === "dm-0" ? { state: "ended", text: "first answer" } : { state: "working" });
  stampDataFormat(dir, "next", { writes: 4, reads: 4 });
  disk.save(saved);
  checkDataFormat(dir, "reader");
  updates.push({ update_id: 10, message: { date: 2, chat: { type: "private", id: 55 },
    from: { id: 55, is_bot: false }, text: "more work" } });
  telegram.start();
  await expect.poll(() => sent).toContain("first answer");
  await expect.poll(() => sent.some(text => text.includes("queue is full"))).toBe(true);
  await expect.poll(() => disk.load()?.members[0]!.pending).toEqual(pending.slice(1));
  telegram.stop();
  const result = vi.spyOn(chat, "result");
  telegram.start();
  await expect.poll(() => result.mock.calls[0]?.[3]).toEqual(pending.slice(1));
  expect(chat.submit).not.toHaveBeenCalled();
  expect(sent.filter(text => text === "first answer")).toHaveLength(1);
});

it.each(["waiting", "working"] as const)("checks the current state of a notified second request for /status (%s)", async state => {
  const saved = account();
  saved.members[0]!.pending = [{ id: "first", person: "owner" }, { id: "second", person: "owner", notified: true }];
  const { telegram, updates, sent } = fixture((_bot, _thread, id) =>
    id === "second" && state === "waiting" ? { state: "waiting" } : { state: "working" }, saved);
  updates.push({ update_id: 10, message: { date: 2, chat: { type: "private", id: 55 },
    from: { id: 55, is_bot: false }, text: "/status" } });
  telegram.start();
  const status = state === "waiting" ? "Open the Telegram conversation in OpenMausBot to continue." : "MausBot is working on your messages.";
  await expect.poll(() => sent).toEqual([status + " Pending requests: 2."]);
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

it("falls back to the original text if Telegram refuses both rich and entity formatting", async () => {
  const { telegram, send, parts, disk } = fixture(() => ({ state: "ended", text: "**hello**" }), account());
  send.mockImplementationOnce(() => error(400));
  telegram.start();
  await expect.poll(() => disk.load()?.members[0]!.pending).toEqual([]);
  expect(parts.map(part => part.text)).toEqual(["hello", "**hello**"]);
  expect(parts[1]?.entities).toBeUndefined();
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
  expect(read({ text: "ordinary chat", quote: { text: "@TestMausBot hello" } })).toBeUndefined();
  expect(read({ text: "continue", reply_to_message: { ...reply.reply_to_message, text: "earlier bot answer" } })).toMatchObject({
    input: "continue", replyContext: "earlier bot answer",
  });
  expect(read({ ...reply, text: "/ask@OtherBot hello" })).toBeUndefined();
  for (const fields of [{ text: "ordinary chat" }, { text: "@TestMausBotOther hello" }, { sender_chat: {} },
    { from: { id: 55, is_bot: true } }, { via_bot: {} }, { is_topic_message: true },
    { text: "hello", reply_to_message: { from: { id: 124, is_bot: true } } }]) {
    expect(read({ text: "@TestMausBot hi", ...fields })).toBeUndefined();
  }
});

it("keeps a same-chat Telegram reply separate from the new message", () => {
  const message = { chat: { id: 55, type: "private" }, date: 10, from: { id: 55, is_bot: false }, text: "详细解释一下" };
  const read = (fields: object) => telegramMessage({ update_id: 12, message: { ...message, ...fields } }, "TestMausBot", 4567);
  const original = { from: { id: 4567, is_bot: true }, text: "first line\n引用的内容 🧀" };
  expect(read({ reply_to_message: original })).toMatchObject({ input: message.text, replyContext: original.text });
  expect(read({ reply_to_message: original, quote: { text: "引用的内容 🧀", position: 11 } })).toMatchObject({
    input: message.text, replyContext: "引用的内容 🧀",
  });
  expect(read({ reply_to_message: { caption: "previous photo caption" } })?.replyContext).toBe("previous photo caption");
  expect(read({ reply_to_message: { text: "/new" }, text: "/status" })?.input).toBe("/status");
  expect(read({ reply_to_message: { text: 123 }, quote: { text: {} } })?.replyContext).toBeUndefined();
  expect(read({ reply_to_message: { photo: [{ file_id: "not-downloaded" }] } })?.replyContext).toBeUndefined();
  expect(read({ external_reply: { chat: { id: -99 }, message_id: 10 }, quote: { text: "outside this chat" } })?.replyContext).toBeUndefined();
});

it("reads visible text in a quoted rich Telegram message without carrying hidden metadata", () => {
  const message = { chat: { id: 55, type: "private" }, date: 10, from: { id: 55, is_bot: false }, text: "why?" };
  const rich_message = { blocks: [
    { type: "heading", text: "Heading" },
    { type: "paragraph", text: ["A ", { type: "url", text: { type: "bold", text: "visible link" }, url: "https://example.org/hidden" }] },
    { type: "list", items: [{ blocks: [{ type: "paragraph", text: "Item" }] }] },
  ] };
  const read = (fields: object) => telegramMessage({ update_id: 12, message: { ...message, ...fields } }, "TestMausBot", 4567);
  const reply_to_message = { rich_message };
  expect(read({ reply_to_message })?.replyContext).toBe("Heading\nA visible link\nItem");
  expect(read({ reply_to_message, quote: { text: "", rich_texts: ["selected ", { type: "bold", text: "words" }] } })?.replyContext).toBe("selected words");
  const long = "a".repeat(4095) + "🧀" + "tail";
  const clipped = read({ reply_to_message: { text: long } })?.replyContext;
  expect(clipped?.length).toBeLessThanOrEqual(4096);
  expect(clipped?.endsWith("…")).toBe(true);
  expect(clipped).not.toMatch(/[\uD800-\uDBFF]…$/);
});

it("rejects malformed and oversized voice notes before decoding", async () => {
  const signal = new AbortController().signal;
  await expect(voiceWav(Buffer.from("OggS"), signal)).rejects.toThrow("Invalid");
  await expect(voiceWav(Buffer.alloc(MAX_VOICE_BYTES + 1), signal)).rejects.toThrow("Invalid");
});

it("sends only the sound of a voice note, unpacked only where it must be, and none over two minutes", async () => {
  const signal = new AbortController().signal;
  const heard: string[] = [];
  const sent: File[] = [];
  let refuse = false;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const form = init.body as FormData;
    sent.push((form.get("audio") ?? form.get("file")) as File);
    heard.push(sent.at(-1)!.name);
    return refuse && heard.length === 1 ? Response.json({ message: "invalid_audio" }, { status: 400 }) : Response.json({ text: "hello" });
  }));
  cleanup.push(() => vi.unstubAllGlobals());
  const fish = telegramVoice(() => ({ tts: { fishKey: "k" } }) as never);
  const deepseek = telegramVoice(() => ({ deepseek: { key: "k" }, tts: { provider: "deepseek" } }) as never);
  expect(await fish.hear(oggSilence(2), signal)).toBe("hello");
  expect(await deepseek.hear(oggSilence(2), signal)).toBe("hello");
  expect(heard.splice(0)).toEqual(["speech.ogg", "speech.wav"]);
  refuse = true;
  expect(await fish.hear(oggSilence(2), signal)).toBe("hello");
  expect(heard.splice(0)).toEqual(["speech.ogg", "speech.wav"]);
  refuse = false;
  const [head, tags, ...sound] = readPages(oggSilence(2));
  const words = Buffer.concat([Buffer.from(tags!.body), Buffer.from("12 Example Street")]);
  const tagged = Buffer.concat([head!, { ...tags!, lacing: [words.length], body: words }, ...sound].map((page) => writePage(page)));
  expect(await fish.hear(tagged, signal)).toBe("hello");
  expect(heard.splice(0)).toEqual(["speech.ogg"]);
  expect(tagged.includes("Example Street")).toBe(true);
  expect(Buffer.from(await sent.at(-1)!.arrayBuffer()).includes("Example Street")).toBe(false);
  for (const change of [(body: Buffer) => { body[9] = 2; }, (body: Buffer) => { body.writeInt16LE(256, 16); }]) {
    const body = Buffer.from(head!.body);
    change(body);
    expect(await fish.hear(Buffer.concat([{ ...head!, body }, tags!, ...sound].map((page) => writePage(page))), signal)).toBe("hello");
    expect(heard.splice(0)).toEqual(["speech.wav"]);
  }
  const oddNote = oggSilence(2);
  oddNote[22]! ^= 1;
  expect(await fish.hear(oddNote, signal)).toBe("hello");
  expect(heard.splice(0)).toEqual(["speech.wav"]);
  const longOddNote = oggSilence(125);
  longOddNote[22]! ^= 1;
  await expect(fish.hear(longOddNote, signal)).rejects.toThrow("Voice limit");
  await expect(fish.hear(oggSilence(120.1), signal)).rejects.toThrow("Voice limit");
  await expect(fish.hear(oggSilence(125), signal)).rejects.toThrow("Voice limit");
  expect(heard).toEqual([]);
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


it("renders only bold entities with UTF-16 offsets and leaves code and unmatched markup alone", () => {
  expect(telegramFormat("🧀 **你好** and __bold__")).toEqual({
    text: "🧀 你好 and bold",
    entities: [{ type: "bold", offset: 3, length: 2 }, { type: "bold", offset: 10, length: 4 }],
  });
  expect(telegramFormat("`**literal**`, **unfinished")).toEqual({ text: "`**literal**`, **unfinished" });
  expect(telegramFormat("**with <angle brackets>**")).toEqual({
    text: "with <angle brackets>", entities: [{ type: "bold", offset: 0, length: 21 }],
  });
});

it.each(["none", "parked", "joined"])("keeps the first live preview ahead of a queued follow-up (predecessor: %s)", async predecessor => {
  vi.useFakeTimers();
  const saved = account();
  const ids = predecessor === "none" ? ["live", "queued"] : [predecessor, "live", "queued"];
  saved.members[0]!.pending = ids.map(id => ({ id, person: "owner" }));
  const { telegram, drafts } = fixture((_bot, _thread, id) => ({
    state: "working", delegated: id === "parked", preview: id === "live" ? "Still streaming" : undefined,
  }), saved);
  telegram.start();
  await vi.advanceTimersByTimeAsync(3800);
  expect(drafts[0]).toMatchObject({ text: "Still streaming" });
});

it("renews typing, previews private progress under one draft ID, and sends the durable final once", async () => {
  vi.useFakeTimers();
  let result: ReturnType<TelegramChat["result"]> = { state: "working" };
  const { telegram, typing, drafts, parts, disk } = fixture(() => result, account());
  telegram.start();
  await vi.advanceTimersByTimeAsync(3801);
  expect(typing).toHaveLength(2);
  expect(drafts).toEqual([]);
  result = { state: "working", delegated: true };
  telegram.changed("task");
  await vi.advanceTimersByTimeAsync(3800);
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ chat_id: 55, text: "MausBot is coordinating work." });
  result = { state: "working", preview: "**Found it**" };
  telegram.changed("task");
  await vi.advanceTimersByTimeAsync(3800);
  expect(drafts[1]).toMatchObject({ draft_id: drafts[0]!.draft_id, text: "Found it", entities: [{ type: "bold", offset: 0, length: 8 }] });
  expect(drafts[0]!.draft_id).toBeGreaterThan(0);
  result = { state: "ended", text: "**Done**" };
  telegram.changed("task");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(drafts).toHaveLength(2);
  expect(typing).toHaveLength(2);
  expect(parts).toMatchObject([{ chat_id: 55, text: "Done", entities: [{ type: "bold", offset: 0, length: 4 }] }]);
  expect(disk.load()?.members[0]!.pending).toEqual([]);
});

it("falls back to typing on servers that do not support private drafts; never drafts to a group", async () => {
  vi.useFakeTimers();
  const saved = account();
  saved.groups.push({ chatId: -7, topic: 41, key: "k", title: "Group", since: 1, botId: "bot", threadId: "shared",
    pending: [{ id: "second", person: "owner" }] });
  const { telegram, chat, sendDraft, parts, typing, drafts } = fixture(() => ({ state: "working", delegated: true, preview: "Parent answer" }), saved);
  sendDraft.mockImplementation(() => error(404));
  telegram.start();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(drafts.map(draft => draft.chat_id)).toEqual([55]);
  expect(typing.filter(call => call.chat_id === -7)).toHaveLength(3);
  expect(typing.filter(call => call.chat_id === -7).every(call => call.message_thread_id === 41)).toBe(true);
  expect(typing.filter(call => call.chat_id === 55)).toHaveLength(2);
  chat.result = () => ({ state: "ended", text: "Final answer" });
  telegram.changed();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(parts).toHaveLength(2);
  expect(parts.every(part => part.text === "Final answer")).toBe(true);
  expect(drafts).toHaveLength(1);
  expect(typing).toHaveLength(5);
});

it("stops ephemeral updates after consent is revoked or the bot needs input", async () => {
  vi.useFakeTimers();
  let result: ReturnType<TelegramChat["result"]> = { state: "working", preview: "Before revocation" };
  const { telegram, chat, parts, typing, drafts } = fixture(() => result, account());
  telegram.start();
  await vi.advanceTimersByTimeAsync(1);
  expect(drafts).toHaveLength(1);
  result = { state: "waiting" };
  telegram.changed();
  await vi.advanceTimersByTimeAsync(8000);
  expect(parts).toHaveLength(1);
  expect(parts[0]?.text).toContain("needs your input");
  expect(typing).toEqual([]);
  result = { state: "working", preview: "After input" };
  telegram.changed();
  await vi.advanceTimersByTimeAsync(1);
  expect(drafts).toHaveLength(2);
  chat.allowed = () => false;
  result = { state: "working", preview: "No longer allowed" };
  await vi.advanceTimersByTimeAsync(8000);
  telegram.changed();
  expect(drafts).toHaveLength(2);
  expect(typing).toEqual([]);
});

it("previews only stored parent replies explicitly attached to the current Telegram request", () => {
  const request: Message = { id: "parent", at: 0, role: "user", kind: "text", sendId: "tg", requestPending: true };
  const line: Message = { id: "reply", at: 1, role: "bot", kind: "text", requestMessageId: request.id, itemId: "completed-item", text: "Allowed parent prose" };
  const live = { busy: true, queued: false, handedOn: false, preview: true };
  const pending = [{ id: "tg", person: "owner" }];
  const records: Message[] = [request, line,
    { ...line, id: "not-an-item", itemId: undefined, text: "Stored route note" },
    { ...line, id: "stranger", requestMessageId: "other", text: "Unrelated reply" },
    { ...line, id: "tool", kind: "activity", tool: { name: "child", output: "Private result" } },
    { ...line, id: "attachment", text: '<attached-image path="/local-only" />' },
    { ...line, id: "child", threadRef: { botId: "other", threadId: "elsewhere", title: "Private child" }, text: "Child result" }];
  expect(telegramReply("bot", records, "tg", live, pending)).toEqual({ state: "working", preview: "Allowed parent prose", delegated: false });
  expect(telegramReply("bot", records, "tg", { ...live, preview: false }, pending)).toEqual({ state: "working", preview: undefined, delegated: false });
  expect(telegramReply("bot", records, "tg", { ...live, handedOn: true }, pending)).toEqual({ state: "working", preview: undefined, delegated: true });
  expect(telegramReply("bot", records, "not-tg", live, pending)).toEqual({ state: "ended" });
  const next: Message = { ...request, id: "next", sendId: "next-tg" };
  const final: Message = { ...line, id: "final", turnTerminal: true, text: "Original parent result" };
  const settled = [{ ...request, requestPending: false }, ...records.slice(1), next, { ...final, requestMessageId: next.id }, final];
  expect(telegramReply("bot", settled, "tg", live, pending)).toEqual({ state: "ended", text: "Original parent result" });
});

it("keeps a delegated Telegram request pending when another message arrives and delivers both final replies", async () => {
  const first: Message = { id: "m-first", at: 0, role: "user", kind: "text", sendId: "first", requestPending: true };
  const interim: Message = { id: "m-interim", at: 1, role: "bot", kind: "text", requestMessageId: first.id, text: "Working on it…" };
  const second: Message = { id: "m-second", at: 2, role: "user", kind: "text", sendId: "second", requestPending: false };
  const secondReply: Message = { id: "m-second-reply", at: 3, role: "bot", kind: "text", requestMessageId: second.id, turnTerminal: true, text: "Answer to second" };
  let records: Message[] = [first, interim, second, secondReply];
  let delegatedFirst = true;
  const saved = account();
  saved.members[0]!.pending = [{ id: "first", person: "owner" }, { id: "second", person: "owner" }];
  const { telegram, sent, disk } = fixture((botId, _threadId, id, pending) =>
    telegramReply(botId, records, id, {
      busy: false, queued: false, handedOn: delegatedFirst,
      requestHandedOn: delegatedFirst && id === "first", preview: true,
    }, pending), saved);
  telegram.start();
  await expect.poll(() => sent).toEqual(["Answer to second"]);
  expect(disk.load()?.members[0]!.pending.map((item) => item.id)).toEqual(["first"]);
  expect(sent.some((text) => text.includes("No answer"))).toBe(false);

  delegatedFirst = false;
  records = [
    { ...first, requestPending: false }, interim, second, secondReply,
    { id: "m-first-final", at: 4, role: "bot", kind: "text", requestMessageId: first.id, turnTerminal: true, text: "Final delegated answer" },
  ];
  telegram.changed("task");
  await expect.poll(() => disk.load()?.members[0]!.pending).toEqual([]);
  expect(sent).toEqual(["Answer to second", "Final delegated answer"]);
});

it("flushes after root completion and delivers the resumed reply once idle with a later request parked", async () => {
  const first: Message = { id: "a", at: 1, role: "user", kind: "text", sendId: "first", requestPending: true };
  const later: Message = { ...first, id: "b", at: 2, sendId: "second" };
  const path: Message[] = [first, later, { id: "answer", at: 3, role: "bot", kind: "text", turnTerminal: true, turnSucceeded: true, requestMessageId: first.id, text: "Resumed answer" }];
  const owner = { messageId: later.id, reportAnchor: { nodeId: "root", messageId: first.id } };
  const saved = account();
  saved.members[0]!.pending = [{ id: "first", person: "owner" }, { id: "second", person: "owner", notified: true }];
  let busy = true;
  let checkedLater = false;
  const { telegram, sent, disk } = fixture((botId, _thread, id, pending) => {
    if (id === "second") { checkedLater = true; return { state: "waiting" }; }
    return telegramReply(botId, path, id, {
      busy, queued: false, handedOn: true, preview: false,
      requestHandedOn: ownsBusyReply(owner, first.id, () => busy),
    }, pending);
  }, saved);
  telegram.start();
  await expect.poll(() => checkedLater).toBe(true);
  expect(sent).toEqual([]);
  busy = false;
  telegram.changed("task");
  await expect.poll(() => sent).toEqual(["Resumed answer"]);
  expect(disk.load()?.members[0]!.pending.map(item => item.id)).toEqual(["second"]);
});
