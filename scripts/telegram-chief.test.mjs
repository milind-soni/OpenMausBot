import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completedText, deliver, ownerText, receive, runTelegramChief, telegramParts } from "./telegram-chief.mjs";

const owner = 42, startedAt = 100_000;
const update = (update_id, text, patch = {}) => ({ update_id, message: {
  date: 101, from: { id: owner, is_bot: false }, chat: { id: owner, type: "private" }, text, ...patch,
} });
const row = (id, text, patch = {}) => ({ id, text, role: "bot", kind: "text", turnTerminal: true, turnCompletedAt: 101_000, ...patch });
const fresh = () => ({ offset: 0, startedAt, sent: [], pending: null });

describe("private Telegram Chief bridge", () => {
  it("accepts only the configured owner speaking in the private conversation", () => {
    expect(ownerText(update(1, "hello"), owner, startedAt)).toBe("hello");
    for (const patch of [
      { from: { id: 43, is_bot: false } }, { chat: { id: owner, type: "group" } },
      { from: { id: owner, is_bot: true } }, { forward_origin: {} }, { via_bot: {} }, { date: 1 },
    ]) expect(ownerText(update(1, "hello", patch), owner, startedAt)).toBeNull();
  });

  it("preserves a twenty-message burst and safely resubmits only the unconfirmed input", async () => {
    const state = fresh(), save = vi.fn(), submit = vi.fn();
    const updates = Array.from({ length: 20 }, (_, i) => update(i + 1, `Message ${i + 1}`));
    submit.mockRejectedValueOnce(new Error("no confirmed receipt"));
    await expect(receive(updates, state, owner, submit, save)).rejects.toThrow("no confirmed receipt");
    expect(state.offset).toBe(0);
    await receive(updates.reverse(), state, owner, submit, save);
    expect(submit.mock.calls.slice(1)).toEqual(updates.reverse().map((u, i) => [u.message.text, `telegram-42-${i + 1}`]));
    expect(state.offset).toBe(21);
    await receive(updates, state, owner, submit, save);
    expect(submit).toHaveBeenCalledTimes(21);
  });

  it("does not forward tools, other people's text, drafts, or pre-binding replies", async () => {
    const state = fresh(), send = vi.fn(), save = vi.fn();
    const messages = [row("old", "old", { turnCompletedAt: 90_000 }), row("tool", "hidden", { kind: "activity" }),
      row("person", "person", { role: "user" }), row("draft", "draft", { turnTerminal: false }), row("one", "reviewed result")];
    expect(completedText(messages[3], startedAt)).toBeNull();
    await deliver(messages, state, send, save);
    await deliver(messages, JSON.parse(JSON.stringify(state)), send, save);
    expect(send.mock.calls).toEqual([["reviewed result"]]);
  });

  it("does not blindly resend an uncertain Telegram result", async () => {
    const state = fresh(), send = vi.fn().mockRejectedValue(new Error("timed out")), save = vi.fn();
    const messages = [row("one", "result")];
    await expect(deliver(messages, state, send, save)).rejects.toThrow("timed out");
    expect(state.pending).toBe("one");
    await expect(deliver(messages, state, send, save)).rejects.toThrow("manual reconciliation");
    expect(send).toHaveBeenCalledOnce();
  });

  it("uses only the bound app route and mirrors its completed reply to the approved DM", async () => {
    const dir = await mkdtemp(join(tmpdir(), "telegram-chief-test-"));
    const stateFile = join(dir, "state.json"), stop = new AbortController();
    const requested = [];
    const fakeFetch = vi.fn(async (url, options) => {
      const address = new URL(url);
      const body = options.body ? JSON.parse(options.body) : null;
      requested.push([address.host, address.pathname, body]);
      if (address.hostname === "127.0.0.1") {
        expect(options.headers.authorization).toBe("Bearer demo-client-token");
        if (address.pathname === "/api/bots") return Response.json({ bots: [{
          id: "chief", chiefOfStaff: true, mainThreadId: "main", threadId: "another-open-conversation",
        }] });
        if (address.pathname === "/api/bots/chief/messages") return Response.json({ ok: true, queued: true, threadId: "main" });
        if (address.pathname === "/api/threads/main/messages") {
          return Response.json({ messages: [row("reply", "Checked.", { turnCompletedAt: Date.now() + 500 })] });
        }
      } else if (address.hostname === "api.telegram.org") {
        expect(options.headers.authorization).toBeUndefined();
        if (address.pathname.endsWith("/getUpdates")) return Response.json({ ok: true, result: [
          update(4, "Check the catalog.", { date: Math.ceil(Date.now() / 1000) }),
        ] });
        if (address.pathname.endsWith("/sendMessage")) {
          stop.abort();
          return Response.json({ ok: true, result: { message_id: 5 } });
        }
      }
      return Response.json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fakeFetch);
    try {
      await writeFile(join(dir, "tg"), "42:synthetic_token_123456", { mode: 0o600 });
      await writeFile(join(dir, "client"), "demo-client-token", { mode: 0o600 });
      await runTelegramChief({
        OMB_TELEGRAM_CHIEF_BOT: "chief", OMB_TELEGRAM_CHIEF_THREAD: "main", OMB_TELEGRAM_USER_ID: "42",
        OMB_TELEGRAM_STATE: stateFile, OMB_TELEGRAM_TOKEN_FILE: join(dir, "tg"),
        OMB_TELEGRAM_CLIENT_TOKEN_FILE: join(dir, "client"),
      }, stop.signal);
      expect(requested.find(([, path]) => path === "/api/bots/chief/messages")?.[2]).toEqual({
        threadId: "main", text: "Check the catalog.", sendId: "telegram-42-4", followUp: "queue",
      });
      expect(requested.at(-1)?.[2]).toEqual({ chat_id: 42, text: "Checked.", link_preview_options: { is_disabled: true } });
      expect(JSON.parse(await readFile(stateFile, "utf8"))).toMatchObject({ offset: 5, pending: null, sent: ["reply"] });
    } finally {
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("splits long replies without changing text or cutting UTF-16 pairs", () => {
    const text = "a".repeat(3899) + "😀".repeat(2000);
    const parts = telegramParts(text);
    expect(parts.join("")).toBe(text);
    expect(parts.every(part => part.length <= 3900 && !/[\uD800-\uDBFF]$/.test(part))).toBe(true);
  });
});
