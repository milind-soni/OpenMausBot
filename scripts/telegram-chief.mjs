// An opt-in, text-only bridge for a trusted owner's private Telegram chat.
// It uses a normal client session: neither a public webhook nor an owner Bot API key.
import { readFile, writeFile, rename, open, unlink, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const SAFE_ID = /^[\w-]{1,128}$/;
const MAX_PAGE = 200;

export function ownerText(update, owner, startedAt) {
  const m = update.message;
  if (m?.chat?.type !== "private" || m.chat.id !== owner || m.from?.id !== owner
    || m.from.is_bot !== false || m.forward_origin || m.is_automatic_forward || m.via_bot
    || !Number.isSafeInteger(m.date) || m.date * 1000 + 999 < startedAt
    || typeof m.text !== "string" || !m.text.trim()) return null;
  return m.text;
}

export function completedText(message, startedAt) {
  return message?.role === "bot" && message.kind === "text" && message.turnTerminal === true
    && typeof message.id === "string" && message.id.length > 0
    && Number.isFinite(message.turnCompletedAt) && message.turnCompletedAt > startedAt
    && typeof message.text === "string" && message.text.trim()
    ? message.text : null;
}

// Count UTF-16 units conservatively for Telegram, without splitting a surrogate pair.
export function telegramParts(text) {
  const parts = [];
  let part = "";
  for (const char of text) {
    if (part.length + char.length > 3900) { parts.push(part); part = ""; }
    part += char;
  }
  if (part) parts.push(part);
  return parts;
}

export async function receive(updates, state, owner, submit, save) {
  for (const update of [...updates].sort((a, b) => a.update_id - b.update_id)) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < state.offset) continue;
    const text = ownerText(update, owner, state.startedAt);
    // Record the offset only after MausBot explicitly accepted or queued the message.
    if (text !== null) await submit(text, `telegram-${owner}-${update.update_id}`);
    state.offset = update.update_id + 1;
    await save();
  }
}

export async function deliver(messages, state, send, save) {
  if (state.pending) throw new Error("Telegram delivery needs manual reconciliation; it will not be retried automatically.");
  const delivered = new Set(state.sent);
  for (const message of messages) {
    const text = completedText(message, state.startedAt);
    if (text === null || delivered.has(message.id)) continue;
    // Telegram sendMessage has no idempotency key. On an uncertain send, stop rather than duplicate it.
    if (state.sent.length >= 50_000) throw new Error("The delivery ledger is full; rotate the binding state before continuing.");
    state.pending = message.id;
    await save();
    for (const part of telegramParts(text)) await send(part);
    state.sent.push(message.id);
    delivered.add(message.id);
    state.pending = null;
    await save();
  }
}

async function secret(path) {
  if (!path) throw new Error("A token file is missing.");
  const info = await stat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) throw new Error("Token files must be private regular files.");
  return (await readFile(path, "utf8")).trim();
}

async function response(url, options, service, timeout = 10000) {
  let res, body;
  try {
    res = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(timeout) });
    body = await res.json();
  } catch { throw new Error(`${service} request failed or its response was unreadable.`); }
  if (!res.ok || !body || typeof body !== "object") throw new Error(`${service} refused the request (HTTP ${res.status}).`);
  return body;
}

export async function runTelegramChief(env = process.env, signal) {
  const bot = env.OMB_TELEGRAM_CHIEF_BOT ?? "", thread = env.OMB_TELEGRAM_CHIEF_THREAD ?? "";
  const owner = Number(env.OMB_TELEGRAM_USER_ID), port = Number(env.OMB_TELEGRAM_MAUS_PORT ?? 8799);
  const file = env.OMB_TELEGRAM_STATE;
  if (!SAFE_ID.test(bot) || !SAFE_ID.test(thread) || !Number.isSafeInteger(owner) || owner <= 0
    || !Number.isInteger(port) || port < 1 || port > 65535 || !file?.startsWith("/")) {
    throw new Error("Set the fixed Chief bot and conversation IDs, owner ID, local port and absolute private state path.");
  }
  const telegramToken = await secret(env.OMB_TELEGRAM_TOKEN_FILE);
  const mausToken = await secret(env.OMB_TELEGRAM_CLIENT_TOKEN_FILE);
  if (!/^\d+:[\w-]{15,}$/.test(telegramToken) || !mausToken) throw new Error("A token file has an invalid format.");
  const maus = (path, body) => response(`http://127.0.0.1:${port}${path}`, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: { authorization: `Bearer ${mausToken}`, "content-type": "application/json" },
  }, "MausBot");
  const telegram = async (method, body) => {
    const reply = await response(`https://api.telegram.org/bot${telegramToken}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }, "Telegram");
    if (reply.ok !== true) throw new Error("Telegram refused the request.");
    return reply.result;
  };
  const lockPath = `${file}.lock`;
  const lock = await open(lockPath, "wx", 0o600).catch(() => { throw new Error("The bridge is already running, or its state lock needs recovery."); });
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  signal?.addEventListener("abort", shutdown, { once: true });
  if (signal?.aborted) shutdown();
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  try {
    const binding = { bot, thread, owner, port, telegramBot: telegramToken.split(":")[0] };
    const state = await readFile(file, "utf8").then(JSON.parse).catch(e => {
      if (e.code === "ENOENT") return { binding, offset: 0, startedAt: Date.now(), sent: [], pending: null, lastPage: [] };
      throw new Error("The bridge state file is unreadable.");
    });
    if (Object.keys(binding).some(key => state.binding?.[key] !== binding[key])
      || !Number.isSafeInteger(state.offset) || !Number.isFinite(state.startedAt)
      || !Array.isArray(state.sent) || !Array.isArray(state.lastPage)) throw new Error("The bridge state does not match this binding.");
    if (state.pending) throw new Error("Reconcile the pending Telegram delivery before restarting.");
    const save = async () => {
      const next = `${file}.next`;
      await writeFile(next, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      await rename(next, file);
    };
    await save();
    const fleet = await maus("/api/bots?messages=0");
    const chief = fleet.bots?.find(item => item.id === bot);
    if (chief?.chiefOfStaff !== true || (chief.mainThreadId ?? chief.threadId) !== thread) {
      throw new Error("The configured conversation is not this Chief's main chat.");
    }
    while (!stop.signal.aborted) {
      const updates = await telegram("getUpdates", { offset: state.offset, timeout: 2, allowed_updates: ["message"] });
      if (!Array.isArray(updates)) throw new Error("Unexpected Telegram update list.");
      await receive(updates, state, owner, async (text, sendId) => {
        const receipt = await maus(`/api/bots/${bot}/messages`, { threadId: thread, text, sendId, followUp: "queue" });
        if (receipt.ok !== true || receipt.threadId !== thread) throw new Error("MausBot did not confirm this send to the bound conversation.");
      }, save);
      const page = await maus(`/api/threads/${thread}/messages?limit=${MAX_PAGE}`);
      if (!Array.isArray(page.messages)) throw new Error("Unexpected MausBot transcript.");
      const ids = page.messages.map(message => message.id);
      if (page.hasMore && state.lastPage.length > 0 && !ids.some(id => state.lastPage.includes(id))) {
        throw new Error("The transcript moved beyond the bridge's read window; halted instead of missing or replaying replies.");
      }
      await deliver(page.messages, state,
        text => telegram("sendMessage", { chat_id: owner, text, link_preview_options: { is_disabled: true } }), save);
      state.lastPage = ids;
      await save();
      await delay(500, undefined, { signal: stop.signal }).catch(error => { if (error.name !== "AbortError") throw error; });
    }
  } finally {
    process.removeListener("SIGINT", shutdown);
    signal?.removeEventListener("abort", shutdown);
    process.removeListener("SIGTERM", shutdown);
    await lock.close();
    await unlink(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTelegramChief().catch(error => {
    const safe = String(error?.message ?? "unknown error").replace(/https?:\/\/[^\s]+/g, "[URL]");
    console.error(`Telegram Chief bridge stopped: ${safe}`);
    process.exitCode = 1;
  });
}
