import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";

it("pairs a private Telegram account and carries messages through the real direct send path", async () => {
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_TELEGRAM: "1", FAKE_CLAUDE_MODE: "happy" });
  const { url, dataDir } = fixture.info;
  const api = async (body?: unknown, status = 200) => {
    const res = await fetch(url + "/api/telegram", {
      method: body === null ? "DELETE" : body ? "POST" : "GET",
      headers: { origin: url, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await res.json() as { state: string; startUrl?: string; threadId?: string; working?: boolean };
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
    send(update(6, "/status"), update(7, "/new"), update(8, "again"));
    await expect.poll(() => replies().length, { timeout: 15_000 }).toBe(2);
    const next = (await api()).threadId;
    expect(next).toBeTruthy();
    expect(next).not.toBe(first.threadId);
    expect(sent().filter(row => row.action === "typing")).toHaveLength(2);
    const photo = update(9, "");
    send({ ...photo, message: { ...photo.message, photo: [{ file_id: "fixture" }], caption: "What is in this picture?" } });
    await expect.poll(() => replies().length, { timeout: 15_000 }).toBe(3);
    expect((await api()).threadId).toBe(next);
    expect(readdirSync(join(dataDir, "attachments")).some(file => file.endsWith(".png"))).toBe(true);
    expect(sent().every(row => row.chat_id === 123)).toBe(true);
    expect(await api(null)).toEqual({ state: "off" });
    expect(existsSync(join(dataDir, "telegram.json.enc"))).toBe(false);
    expect(existsSync(join(dataDir, "telegram-key"))).toBe(false);
  } finally { await fixture.close(); }
}, 55_000);
