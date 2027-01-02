import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { TelegramIssue, TelegramStatus } from "../shared/telegram.ts";
import { telegramApi, TelegramError, telegramToken, type TelegramUpdate } from "./telegram-api.ts";
import { telegramDelivery } from "./telegram-delivery.ts";
import { help, owner, telegramMessage, type TelegramViewer } from "./telegram-messages.ts";
import type { TelegramAccount, TelegramMember, TelegramRoute, telegramStore } from "./telegram-store.ts";
import { MAX_VOICE_BYTES, MAX_VOICE_SECONDS, type telegramVoice } from "./telegram-voice.ts";

const lifetime = 10 * 60_000;
const LONGEST_POLL_WAIT_MS = 60_000;
const FRESH_DROP_MS = 60_000;
const FRESH_DROP_POLL_WAIT_MS = 5_000;
const challenge = () => ({ nonce: randomBytes(24).toString("base64url"), expiresAt: Date.now() + lifetime });
type Pair = ReturnType<typeof challenge> & {
  attempts: number; candidate?: { chatId: number; account: string; code: string };
};
type GroupLink = ReturnType<typeof challenge> & { botId: string };
type Session = {
  abort: AbortController; api: ReturnType<typeof telegramApi>; state: TelegramAccount;
  issue?: TelegramIssue; initial?: string; pairs: Map<string, Pair>; links: Map<string, GroupLink>;
  delivery: ReturnType<typeof telegramDelivery>;
};

export interface TelegramChat {
  available(): boolean;
  team: boolean;
  voice: ReturnType<typeof telegramVoice>;
  bot(viewer: Pick<TelegramMember, "person" | "session">): string | undefined;
  manager(member: TelegramMember): boolean;
  choices(viewer: TelegramViewer): { id: string; name: string }[];
  allowed(member: TelegramMember, route: TelegramRoute): boolean;
  thread(member: TelegramMember, route: TelegramRoute): string | undefined;
  submit(member: TelegramMember, route: TelegramRoute, id: string, text: string, photo?: Buffer, replyContext?: string): Promise<void>;
  result(botId: string, threadId: string, id: string, pending: readonly { id: string }[]): { state: "joined" | "working" | "unsettled" | "waiting" | "ended"; text?: string; preview?: string; delegated?: boolean };
}

export function createTelegram(chat: TelegramChat, disk: ReturnType<typeof telegramStore>, request = fetch) {
  let active: Session | undefined, connecting: AbortController | undefined;
  let problem: TelegramIssue | undefined;
  const live = (s: Session) => active === s && !s.abort.signal.aborted && chat.available();
  const memberOf = (s: Session, person: string) => s.state.members.find(m => m.person === person);
  const routes = (s: Session): TelegramRoute[] => [...s.state.members, ...s.state.groups];
  const current = (s: Session, route: TelegramRoute) => live(s) && routes(s).includes(route);
  const pending = new Set<TelegramRoute>();

  function stop() {
    connecting?.abort();
    connecting = undefined;
    active?.abort.abort();
    active = undefined;
    pending.clear();
  }
  function save(s: Session) {
    if (!live(s) || s.initial) return;
    try { disk.save(s.state); }
    catch { stop(); problem = "storage"; throw new TelegramError("storage"); }
  }
  function status(viewer = owner): TelegramStatus {
    if (!chat.available()) return { state: "unavailable" };
    const s = active;
    const flags = chat.team ? { team: true, manager: viewer.manager } : {};
    if (!s || (s.initial && s.initial !== viewer.person)) return viewer.manager ? { state: "off", ...flags, issue: problem } : { state: "unavailable" };
    const { username, groups } = s.state;
    const info = { username, issue: s.issue, ...flags };
    const pair = s.pairs.get(viewer.person);
    if (pair && pair.expiresAt > Date.now()) return {
      state: "pairing", ...info, expiresAt: pair.expiresAt, startUrl: "https://t.me/" + username + "?start=" + pair.nonce,
    };
    const member = memberOf(s, viewer.person);
    if (!member || !chat.bot(member)) return { state: "join", ...info };
    const link = s.links.get(viewer.person);
    return {
      state: "connected", ...info, issue: s.issue ?? s.delivery.lane(member).issue,
      account: member.account, botId: member.botId, threadId: member.threadId, working: !!member.pending.length,
      canHear: chat.voice.canHear(), canSpeak: chat.voice.canSpeak(), spoken: member.spoken,
      ...(viewer.manager ? {
        groupBots: chat.choices(viewer),
        groups: groups.map(({ key, title, botId, topic, threadId }) => ({ key, title, botId, topic, threadId })),
        ...(link && link.expiresAt > Date.now() ? { groupCommand: "/link@" + username + " " + link.nonce, groupExpiresAt: link.expiresAt } : {}),
      } : {}),
    };
  }

  function beginPair(s: Session, viewer: TelegramViewer) {
    if (!live(s) || !chat.bot(viewer) || (s.initial && s.initial !== viewer.person)) throw new TelegramError("unavailable");
    const old = s.pairs.get(viewer.person);
    if (old && old.expiresAt > Date.now()) return;
    const pair = { ...challenge(), attempts: 0 };
    s.pairs.set(viewer.person, pair);
    const timer = setTimeout(() => {
      if (active !== s || s.pairs.get(viewer.person) !== pair) return;
      s.pairs.delete(viewer.person);
      if (s.initial) { stop(); problem = "expired"; }
    }, lifetime);
    timer.unref();
  }

  async function receive(s: Session, update: TelegramUpdate) {
    const state = s.state;
    if (!live(s) || update.update_id < state.offset) return;
    state.offset = update.update_id + 1;
    state.lastUpdate = Date.now();
    const msg = telegramMessage(update, state.username, state.telegramId);
    if (!msg) return;
    const { chat: dest, from, date, direct, topic, voice, photo } = msg;
    const send = async (text: string) => {
      try { await s.api.send(dest.id, text, topic); }
      catch (error) {
        if (!(error instanceof TelegramError) || (error.issue !== "blocked" && error.issue !== "delivery")) throw error;
        const route = direct ? state.members.find(m => m.chatId === dest.id) : state.groups.find(g => g.chatId === dest.id && g.topic === topic);
        if (route && current(s, route)) s.delivery.lane(route).issue = error.issue;
      }
    };
    let input = msg.input;
    if (direct && input.startsWith("/start ")) {
      const pair = [...s.pairs.values()].find(p => input === "/start " + p.nonce && p.expiresAt > Date.now());
      if (!pair || (pair.candidate && pair.candidate.chatId !== from.id)) return;
      const code = pair.candidate?.code ?? String(randomInt(100000, 1000000));
      pair.candidate = { chatId: from.id, account: from.username ? "@" + from.username : String(from.id), code };
      return send("Your OpenMausBot pairing code is " + code + ". Enter it in Apps → Messaging. Never share this code.");
    }
    const actor = state.members.find(m => m.chatId === from.id);
    if (!actor || date < actor.since || !chat.bot(actor)) return;
    const group = state.groups.find(g => g.chatId === dest.id && g.topic === topic);
    if (!direct && input.startsWith("/link ")) {
      const link = s.links.get(actor.person);
      if (!link || link.expiresAt <= Date.now() || input !== "/link " + link.nonce || !chat.manager(actor)) return;
      if (group) return send("Already linked. Remove this group in Apps → Messaging before changing its bot.");
      if (state.groups.length >= 50) return send("Remove a group in Apps → Messaging before adding another.");
      const admin = await s.api.groupAdmin(dest.id, from.id).catch(() => false);
      if (!live(s) || link.expiresAt <= Date.now() || link !== s.links.get(actor.person) || !state.members.includes(actor) || !chat.manager(actor)) return;
      if (!admin) return s.api.send(actor.chatId, "Could not verify that you administer this Telegram group. Check your admin permissions and the bot’s access.");
      const route = { chatId: dest.id, topic, since: date, title: dest.title || String(dest.id), key: randomUUID(), botId: link.botId, pending: [] };
      if (!chat.allowed(actor, route)) return;
      state.groups.push(route);
      s.links.delete(actor.person);
      save(s);
      return send("Linked. Use /ask@" + state.username + " followed by your question, or reply to this message. Only linked accounts can ask for work. Everyone here can see the replies.");
    }
    const route = direct ? actor : group;
    if (!route || date < route.since) return;
    if (!chat.allowed(actor, route) && (input !== "/new" || !chat.allowed(actor, { ...route, threadId: undefined }))) return;
    const valid = () => current(s, route) && state.members.includes(actor) && chat.allowed(actor, route);
    const lane = s.delivery.lane(route);
    if (lane.issue === "blocked") { lane.issue = undefined; void s.delivery.flush(route); }
    if (!input && !photo && !voice) return send("Please send text, a photo or a voice note.");
    if (input === "/status") {
      const { botId, threadId, pending } = route;
      const needsInput = threadId && pending.some(item =>
        item.notified && chat.result(botId, threadId, item.id, pending).state === "waiting");
      const status = needsInput ? "Open the Telegram conversation in OpenMausBot to continue."
        : route.pending.length ? "MausBot is working on your messages." : "MausBot is ready.";
      return send(direct && route.pending.length ? `${status} Pending requests: ${route.pending.length}.` : status);
    }
    if (input === "/new") {
      if (!direct && !chat.manager(actor)) return;
      if (route.pending.length) return send("Let the current work finish before starting a new conversation.");
      delete route.threadId;
      save(s);
      return send("Your next message will start a new conversation.");
    }
    if (direct && /^\/voice (on|off)$/.test(input)) {
      if (input === "/voice on" && !chat.voice.canSpeak()) return send("Set up a voice in OpenMausBot before enabling spoken replies.");
      actor.spoken = input === "/voice on";
      save(s);
      return send(actor.spoken ? "Spoken replies enabled for short answers in this chat." : "Spoken replies disabled.");
    }
    if (input.startsWith("/")) return send(help);
    // Keep new queues readable by the previous release until the format 4 reader has shipped.
    if (route.pending.length >= 8) return send("Your queue is full. Please send this again when the current work finishes.");
    let image: Buffer | undefined;
    if (voice) {
      if (!chat.voice.canHear()) return send("Set up speech recognition in OpenMausBot or send text instead.");
      if (voice.duration > MAX_VOICE_SECONDS || (voice.file_size ?? 0) > MAX_VOICE_BYTES) return send("Please send a voice note under two minutes and 4 MiB.");
      try {
        const audio = await s.api.download(voice.file_id, MAX_VOICE_BYTES);
        if (!valid()) return;
        const transcript = await chat.voice.hear(audio, s.abort.signal);
        input = [input, transcript].filter(Boolean).join("\n");
      } catch {
        if (valid()) await send("Could not transcribe this voice note. Try a shorter recording or send text.");
        return;
      }
    } else if (photo) {
      try { image = await s.api.download(photo); }
      catch {
        if (valid()) await send("Could not read this photo. Try a smaller image or use OpenMausBot.");
        return;
      }
    }
    if (!valid()) return;
    const threadId = chat.thread(actor, route);
    if (!threadId) return send("This conversation is unavailable. Use /new to start another.");
    route.threadId = threadId;
    const id = randomUUID();
    route.pending.push({ id, person: actor.person, voice: direct && actor.spoken });
    lane.starting = id;
    pending.add(route);
    save(s);
    void s.delivery.flush(route);
    try {
      // Do not let earlier chat text become a local command or a new request by itself.
      // The current sender's message remains the request; the quote is reference data.
      await chat.submit(actor, route, id, input, image, msg.replyContext);
    } catch {
      if (!current(s, route)) return;
      route.pending = route.pending.filter(item => item.id !== id);
      save(s);
      await send("MausBot could not start this request. Check OpenMausBot and try again.");
    } finally {
      lane.starting = undefined;
      void s.delivery.flush(route);
    }
  }

  async function listen(s: Session) {
    let failures = 0, failingSince = 0, probing = false;
    while (live(s)) {
      try {
        // Telegram can choose a random, smaller update_id after a week without new updates.
        if (Date.now() - s.state.lastUpdate >= 6 * 86400_000) s.state.offset = 0;
        const updates = await s.api.poll(s.state.offset, probing ? 0 : 30);
        if (s.issue === "network") s.issue = undefined;
        if (probing) s.delivery.linkBack();
        // A proxy or firewall can answer short polls and still cut every held one, so an empty probe proves too little.
        if (!probing || updates.length) failures = 0;
        probing = false;
        for (const update of updates) await receive(s, update);
        if (!updates.length) await wait(200, undefined, { signal: s.abort.signal, ref: false });
      } catch (error) {
        if (!live(s)) break;
        s.issue = error instanceof TelegramError ? error.issue : "network";
        if (s.issue === "token" || s.issue === "conflict" || s.issue === "unavailable") break;
        if (!failures) failingSince = performance.now();
        const fault = error instanceof TelegramError ? error.noAnswer : undefined;
        const freshDrop = (fault === "neverSent" || fault === "brokeOff") && performance.now() - failingSince < FRESH_DROP_MS;
        const longest = freshDrop ? FRESH_DROP_POLL_WAIT_MS : LONGEST_POLL_WAIT_MS;
        const delay = error instanceof TelegramError && error.retryMs || Math.min(longest, 1000 * 2 ** Math.min(failures++, 6));
        probing = failures > 0;
        await wait(delay, undefined, { signal: s.abort.signal, ref: false }).catch(() => {});
      }
    }
  }

  function run(state: TelegramAccount, initial?: string) {
    const abort = new AbortController();
    const api = telegramApi(state.token, abort.signal, request);
    const delivery = telegramDelivery(chat, api, abort.signal, route => current(s, route), person => memberOf(s, person), () => save(s));
    const s: Session = { state, initial, abort, api, delivery, pairs: new Map(), links: new Map() };
    active = s;
    problem = undefined;
    void listen(s);
    for (const route of routes(s)) if (route.pending.length) { pending.add(route); void delivery.flush(route); }
    return s;
  }
  function start() {
    if (active || !chat.available()) return;
    try { const saved = disk.load(); if (saved && saved.team === chat.team) run(saved); }
    catch { problem = "storage"; }
  }
  function drop(s: Session, route: TelegramRoute) {
    pending.delete(route);
    s.delivery.remove(route);
  }
  function forgetPerson(person: string) {
    const s = active;
    if (!s || !chat.team) return;
    if (s.initial === person) { stop(); return; }
    s.pairs.delete(person);
    s.links.delete(person);
    const member = memberOf(s, person);
    if (!member) return;
    drop(s, member);
    s.state.members = s.state.members.filter(m => m !== member);
    for (const group of s.state.groups) group.pending = group.pending.filter(p => p.person !== person);
    save(s);
    for (const group of s.state.groups) if (group.pending.length) void s.delivery.flush(group);
  }
  const heldValues = (): string[] => active ? [active.state.token, ...[...active.pairs.values(), ...active.links.values()].map(({ nonce }) => nonce)] : [];
  function disconnect() {
    stop();
    try { disk.clear(); problem = undefined; }
    catch { problem = "storage"; throw new TelegramError("storage"); }
  }
  return {
    start, stop, status, disconnect, forgetPerson,
    scrub(text: string) {
      return heldValues().reduce((clean, value) => clean.replaceAll(value, "[redacted]"), text);
    },
    heldCount: () => heldValues().length,
    pending(threadId?: string) {
      for (const route of pending) {
        if (!route.pending.length) pending.delete(route);
        else if (!threadId || route.threadId === threadId) return true;
      }
      return false;
    },
    changed(threadId?: string) {
      if (active) for (const route of pending) if (!threadId || route.threadId === threadId) void active.delivery.flush(route);
    },
    async connect(value: string, viewer = owner) {
      const parsed = telegramToken.safeParse(value);
      if (!parsed.success) throw new TelegramError("token");
      if (!viewer.manager || !chat.available() || !chat.bot(viewer) || active || connecting) throw new TelegramError("unavailable");
      const abort = new AbortController();
      connecting = abort;
      try {
        const { username, id: telegramId } = await telegramApi(parsed.data, abort.signal, request).verify();
        if (connecting !== abort || !chat.available()) throw new TelegramError("unavailable");
        const s = run({ token: parsed.data, telegramId, username, team: chat.team, lastUpdate: Date.now(), members: [], groups: [], offset: 0 }, viewer.person);
        beginPair(s, viewer);
      } finally { if (connecting === abort) connecting = undefined; }
    },
    join(viewer: TelegramViewer) {
      if (!active || active.initial || !chat.team) throw new TelegramError("unavailable");
      const previous = memberOf(active, viewer.person);
      if (previous && chat.bot(previous)) throw new TelegramError("unavailable");
      beginPair(active, viewer);
    },
    async pair(code: string, viewer = owner) {
      const s = active, botId = chat.bot(viewer);
      const pair = s?.pairs.get(viewer.person);
      if (!s || !pair || !live(s) || !botId || pair.expiresAt <= Date.now() || (s.initial && !viewer.manager)) throw new TelegramError("expired");
      const candidate = pair.candidate;
      if (s.issue === "conflict" || s.issue === "token") throw new TelegramError(s.issue);
      if (!candidate || candidate.code !== code.trim()) {
        if (++pair.attempts >= 5) {
          s.pairs.delete(viewer.person);
          if (s.initial) { stop(); problem = "expired"; }
          throw new TelegramError("expired");
        }
        throw new TelegramError("code");
      }
      if (s.state.members.some(m => m.chatId === candidate.chatId && m.person !== viewer.person)) throw new TelegramError("unavailable");
      const previous = memberOf(s, viewer.person);
      if (previous) forgetPerson(viewer.person);
      const member: TelegramMember = { botId, person: viewer.person, session: viewer.session, chatId: candidate.chatId,
        account: candidate.account, since: Math.floor(Date.now() / 1000), pending: [] };
      s.state.members.push(member);
      s.links.delete(viewer.person);
      s.initial = undefined;
      s.pairs.delete(viewer.person);
      save(s);
      await s.api.send(candidate.chatId, "Connected to MausBot. " + help).catch(() => {
        if (current(s, member)) s.delivery.lane(member).issue = "delivery";
      });
    },
    group(viewer: TelegramViewer, botId: string) {
      const s = active;
      if (!s || !viewer.manager || !memberOf(s, viewer.person) || !chat.choices(viewer).some(b => b.id === botId)) throw new TelegramError("unavailable");
      s.links.set(viewer.person, { ...challenge(), botId });
    },
    cancelGroup(viewer: TelegramViewer) {
      active?.links.delete(viewer.person);
    },
    removeGroup(viewer: TelegramViewer, key: string) {
      const s = active;
      if (!s || !viewer.manager) throw new TelegramError("unavailable");
      const group = s.state.groups.find(g => g.key === key);
      if (group) { drop(s, group); s.state.groups = s.state.groups.filter(g => g !== group); save(s); }
    },
    unlink(viewer: TelegramViewer) {
      const s = active;
      if (!s) return;
      if (!chat.team || s.initial === viewer.person) { disconnect(); return; }
      if (s.pairs.delete(viewer.person)) return;
      forgetPerson(viewer.person);
    },
    async test(viewer = owner) {
      const s = active;
      const member = s && memberOf(s, viewer.person);
      if (!s || !member || !live(s) || !chat.bot(member)) throw new TelegramError("unavailable");
      if (s.issue === "conflict" || s.issue === "token") throw new TelegramError(s.issue);
      await s.api.send(member.chatId, "Your Telegram connection to MausBot is working.");
      s.delivery.lane(member).issue = undefined;
      if (s.issue === "delivery" || s.issue === "blocked") s.issue = undefined;
      void s.delivery.flush(member);
    },
  };
}
