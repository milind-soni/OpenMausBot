import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hostTimeout } from "./testing/host-timeout.ts";
import type { TelegramStatus } from "../shared/telegram.ts";
import { launchVerificationServer } from "../scripts/control-omb.ts";

it("pairs a private Telegram account and carries messages through the real direct send path", async () => {
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_TELEGRAM: "1", FAKE_CLAUDE_MODE: "happy" },
    undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, config => {
      config.tts = { provider: "fish", fishKey: "fixture", voice: "a".repeat(32) };
    });
  const { url, dataDir } = fixture.info;
  const api = async (body?: unknown, status = 200) => {
    const res = await fetch(url + "/api/telegram", {
      method: body === null ? "DELETE" : body ? "POST" : "GET",
      headers: { origin: url, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await res.json() as TelegramStatus;
    expect(res.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const inbox = join(dataDir, "telegram-inbox.json"), outbox = join(dataDir, "telegram-outbox.jsonl");
  const sent = () => existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const send = (...updates: unknown[]) => writeFileSync(inbox, JSON.stringify(updates));
  const update = (update_id: number, text: string, id = 123, type = "private") => ({
    update_id, message: { chat: { type, id }, from: { id, username: "owner", is_bot: false }, date: Math.floor(Date.now() / 1000), text },
  });
  try {
    expect(await api()).toEqual({ state: "off" });
    const token = "123456789:abcdefghijklmnopqrstuvwxyz123456789";
    const link = await api({ action: "connect", token });
    expect(link.state).toBe("pairing");
    expect(JSON.stringify(link)).not.toContain(token);
    const start = "/start " + new URL(link.startUrl!).searchParams.get("start");
    send(update(1, start, 444, "group"), update(2, start));
    await expect.poll(() => sent()[0]?.text).toMatch(/pairing code is \d{6}/);
    const code = sent()[0].text.match(/\d{6}/)[0];
    expect(await api({ action: "pair", code: "000000" }, 400)).toEqual({ error: "code" });
    const paired = await api({ action: "pair", code });
    expect(paired).toMatchObject({ state: "connected", account: "@owner" });
    expect(paired).not.toHaveProperty("code");
    expect(paired).not.toHaveProperty("startUrl");
    expect(readFileSync(join(dataDir, "telegram.json.enc")).includes(token)).toBe(false);
    await api({ action: "test" });
    send(update(3, "stranger", 777), update(4, "group", 123, "group"), update(5, "hello"), update(5, "duplicate"));
    const replies = () => sent().filter(row => row.text?.includes("hello from fake claude"));
    await expect.poll(() => sent().at(-1)?.text, { timeout: 15_000 }).toContain("hello from fake claude");
    await expect.poll(async () => (await api()).working).toBe(false);
    const first = await api();
    expect(first.threadId).toBeTruthy();
    const again = update(8, "Explain this");
    const command = update(6, "/status");
    send({ ...command, message: { ...command.message, reply_to_message: { text: "not a task" } } }, update(7, "/new"), {
      ...again, message: { ...again.message, reply_to_message: { from: { id: 4567, is_bot: true }, text: "FIRST OPTION\nSECOND OPTION" },
        quote: { text: "SECOND OPTION", position: 13 } },
    });
    await expect.poll(() => replies().length, { timeout: 15_000 }).toBe(2);
    const next = (await api()).threadId;
    expect(next).toBeTruthy();
    expect(next).not.toBe(first.threadId);
    const dumpPrompt = () => JSON.stringify(JSON.parse(readFileSync(join(dataDir, "fake-claude-dump.json"), "utf8")).prompt);
    expect(dumpPrompt()).toContain("Explain this");
    expect(dumpPrompt()).toContain("Telegram reply context");
    expect(dumpPrompt()).toContain("SECOND OPTION");
    expect(dumpPrompt()).not.toContain("FIRST OPTION");
    expect(dumpPrompt()).not.toContain("not a task");
    expect(sent().filter(row => row.action === "typing")).toHaveLength(2);
    const photo = update(9, "");
    send({ ...photo, message: { ...photo.message, photo: [{ file_id: "fixture" }], caption: "What is in this picture?",
      reply_to_message: { caption: "Earlier photo caption" } } });
    await expect.poll(() => replies().length, { timeout: 15_000 }).toBe(3);
    expect((await api()).threadId).toBe(next);
    expect(dumpPrompt()).toContain("Earlier photo caption");
    expect(readdirSync(join(dataDir, "attachments")).some(file => file.endsWith(".png"))).toBe(true);
    expect(sent().every(row => row.chat_id === 123)).toBe(true);
    const note = (id: number, duration: number) => ({ update_id: id, message: {
      ...update(id, "").message, voice: { file_id: "tone", duration },
    } });
    send(update(10, "/voice on"), note(11, 180), note(12, 1));
    await expect.poll(() => sent().some(row => row.bytes > 0), { timeout: 20_000 }).toBe(true);
    expect(sent().some(row => row.text?.includes("under two minutes"))).toBe(true);
    expect(readFileSync(join(dataDir, "fake-claude-dump.json"), "utf8")).toContain("synthetic spoken question");
    const cancelled = await api({ action: "group", botId: paired.botId });
    expect(await api({ action: "cancelGroup" })).not.toHaveProperty("groupCommand");
    const { groupCommand } = await api({ action: "group", botId: paired.botId });
    const group = (id: number, text: string, chatId = -22, topic = 5, sender = 123) => ({ update_id: id, message: {
      ...update(id, text, sender).message, chat: { type: "supergroup", id: chatId, title: "Fixtures" }, is_topic_message: true, message_thread_id: topic,
    } });
    expect(groupCommand).not.toBe(cancelled.groupCommand);
    send(group(13, groupCommand!, -99), group(14, groupCommand!), group(15, "ignore"), group(16, "@FixtureMausBot ignore", -22, 6),
      group(17, "@FixtureMausBot ignore", -22, 5, 987), group(18, "@FixtureMausBot hello"));
    await expect.poll(() => replies().at(-1)?.chat_id, { timeout: 15_000 }).toBe(-22);
    expect(replies().at(-1).message_thread_id).toBe(5);
    expect(replies()).toHaveLength(5);
    const groups = (await api()).groups!;
    expect(groups).toHaveLength(1);
    expect(groups[0]?.threadId).not.toBe(next);
    const reply = group(19, "");
    send({ ...reply, message: { ...reply.message, reply_to_message: { from: { id: 4567, is_bot: true }, rich_message: { blocks: [{ type: "paragraph", text: "Previous group reply" }] } },
      voice: { file_id: "tone", duration: 1 } } });
    await expect.poll(() => replies().length, { timeout: 20_000 }).toBe(6);
    expect(replies().at(-1)).toMatchObject({ chat_id: -22, message_thread_id: 5 });
    expect(dumpPrompt()).toContain("Previous group reply");
    expect(dumpPrompt()).toContain("synthetic spoken question");
    expect(sent().filter(row => row.bytes > 0)).toHaveLength(1);
    expect((await api({ action: "removeGroup", key: groups[0]!.key })).groups).toEqual([]);
    send(group(20, "@FixtureMausBot after removal"), update(21, "/status"));
    await expect.poll(() => sent().at(-1)?.text).toContain("ready");
    expect(sent().filter(row => row.chat_id === -22 && row.action === "typing")).toHaveLength(2);
    expect(await api(null)).toEqual({ state: "off" });
    expect(existsSync(join(dataDir, "telegram.json.enc"))).toBe(false);
    expect(existsSync(join(dataDir, "telegram-key"))).toBe(false);
  } finally { await fixture.close(); }
}, hostTimeout(90_000));

it("keeps Telegram references out of typed stop and teammate mention handling, including queued replies", async () => {
  const gates = mkdtempSync(join(tmpdir(), "omb-telegram-reply-"));
  const gate = join(gates, "finish");
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_TELEGRAM: "1",
    FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_VERSION: "2.1.270" });
  const { url, dataDir } = fixture.info;
  const api = async <T = TelegramStatus>(path: string, body?: unknown, status = 200): Promise<T> => {
    const res = await fetch(url + path, { method: body ? "POST" : "GET",
      headers: { origin: url, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const result = await res.json() as T;
    expect(res.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const inbox = join(dataDir, "telegram-inbox.json"), outbox = join(dataDir, "telegram-outbox.jsonl");
  const sent = () => existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  let sequence = 0;
  const updates: unknown[] = [];
  const send = (text: string, quote?: string) => { updates.push({
    update_id: ++sequence, message: { chat: { type: "private", id: 123 }, from: { id: 123, username: "owner", is_bot: false },
      date: Math.floor(Date.now() / 1000), text, ...(quote ? { reply_to_message: { text: quote }, quote: { text: quote } } : {}) },
  }); writeFileSync(inbox, JSON.stringify(updates)); };
  const poll = { timeout: 15_000, interval: 100 };
  const dump = () => JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
  const prompt = () => JSON.stringify(dump().prompt);
  const mention = "The user named these existing teammates: QuotePeer";
  try {
    await api("/api/bots", { name: "QuotePeer" }, 201);
    const link = await api("/api/telegram", { action: "connect", token: "123456789:abcdefghijklmnopqrstuvwxyz123456789" });
    send("/start " + new URL(link.startUrl!).searchParams.get("start"));
    await expect.poll(() => sent()[0]?.text, poll).toMatch(/pairing code is \d{6}/);
    await api("/api/telegram", { action: "pair", code: sent()[0].text.match(/\d{6}/)[0] });
    send("Inspect the reference", "stop @QuotePeer please");
    await expect.poll(prompt, poll).toContain("Inspect the reference");
    expect(prompt()).toContain("stop @QuotePeer please");
    expect(String(dump().systemPrompt).includes(mention)).toBe(false);
    const threadId = (await api("/api/telegram")).threadId;
    const rows = async () => (await api<{ messages: Array<{ role: string; text?: string; telegramReplyContext?: string }> }>("/api/threads/" + threadId + "/messages")).messages;
    const firstRow = (await rows()).find(row => row.role === "user");
    expect(firstRow).toMatchObject({ text: "Inspect the reference" });
    expect(firstRow).not.toHaveProperty("telegramReplyContext");
    // Context survives on the server without requiring a phone protocol change.
    const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
    try {
      const stored = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'user' AND text = ?").get(threadId!, "Inspect the reference");
      expect(JSON.parse(String(stored?.json))).toMatchObject({
        text: "Inspect the reference", telegramReplyContext: "stop @QuotePeer please",
      });
    } finally { db.close(); }
    send("Queued explanation", "Earlier @QuotePeer reference");
    await expect.poll(async () => (await api("/api/telegram")).working, poll).toBe(true);
    // The gate stays closed: a real typed stop must end the first turn, not join the queue.
    send("stop", "A benign reference");
    await expect.poll(async () => (await rows()).some((row: { text?: string }) => row.text === "stop"), poll).toBe(true);
    await expect.poll(prompt, poll).toContain("Queued explanation");
    expect(prompt()).toContain("Earlier @QuotePeer reference");
    expect(String(dump().systemPrompt).includes(mention)).toBe(false);
    writeFileSync(gate, "finish");
    await expect.poll(async () => (await api("/api/telegram")).working, poll).toBe(false);
    send("@QuotePeer please explain", "Another reference");
    await expect.poll(prompt, poll).toContain("@QuotePeer please explain");
    expect(String(dump().systemPrompt).includes(mention)).toBe(true);
  } finally {
    await fixture.close();
    rmSync(gates, { recursive: true, force: true });
  }
}, hostTimeout(90_000));
