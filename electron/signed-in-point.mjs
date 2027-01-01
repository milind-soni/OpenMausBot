import { createPointConsent } from "./room-speech-consent.mjs";
import { pointTransport } from "./desktop-companion-client.mjs";
import { signInChanged, snapshotSignIns } from "./place-sign-in.mjs";

const validId = id => typeof id === "string" && /^[\w-]+$/.test(id);

export async function signedInSession({ page, origin, selected, signal }) {
  if (!signal || signal.aborted || !selected() || !URL.canParse(origin) ||
      !origin.startsWith("https://") || new URL(origin).origin !== origin) return null;
  function appFrame() {
    try {
      if (page.isDestroyed()) return null;
      const frame = page.mainFrame;
      const url = new URL(frame.url);
      return url.origin === origin && url.pathname === "/" ? frame : null;
    } catch { return null; }
  }
  const frame = appFrame();
  if (!frame) return null;
  const { cookies } = page.session;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  let sessions;
  function changed(_event, cookie, cause, removed) {
    if (signInChanged(origin, sessions, cookie, cause, removed)) controller.abort();
  }
  cookies.on("changed", changed);
  const teardown = ["did-start-navigation", "destroyed", "render-process-gone"];
  const revoke = () => controller.abort();
  for (const event of teardown) page.on(event, revoke);
  lifetime.addEventListener("abort", () => {
    cookies.off("changed", changed);
    for (const event of teardown) page.off(event, revoke);
  }, { once: true });
  function current() {
    if (!lifetime.aborted && selected() && appFrame() === frame) return true;
    revoke();
    return false;
  }
  try {
    sessions = snapshotSignIns(await cookies.get({ url: origin }));
    if (!sessions.size || !current()) {
      controller.abort();
      return null;
    }
  } catch (error) {
    controller.abort();
    throw error;
  }
  return { lifetime, current, revoke };
}

export async function signedInPicker({ page, origin, selected, signal, title, parent, dialog, t }) {
  const session = await signedInSession({ page, origin, selected, signal });
  if (!session) return null;
  const { lifetime, current } = session;
  const attempts = {};
  const remembered = new Set();
  let sending, confirmed;
  const recipients = new Map();
  let generation = new AbortController();
  async function request(path, body, timeout, delivery) {
    if (!current()) throw new Error("Capture destination changed");
    const deadline = AbortSignal.any([lifetime, generation.signal, AbortSignal.timeout(timeout), ...(delivery ? [delivery] : [])]);
    deadline.throwIfAborted();
    const response = await page.session.fetch(origin + path, {
      method: body ? "POST" : "GET", signal: deadline, redirect: "error", cache: "no-store",
      credentials: "include", headers: { Origin: origin, Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    deadline.throwIfAborted();
    if (!current() || !response.ok || response.redirected) throw new Error("Capture destination unavailable");
    const data = await response.json();
    deadline.throwIfAborted();
    if (!current()) throw new Error("Capture destination changed");
    return data;
  }
  async function target(botId, threadId, delivery) {
    if (!delivery || delivery.aborted || !current() || !recipients.get(botId)?.has(threadId)) return null;
    return signedInPoint({
      page, origin, botId, threadId, selected: current,
      signal: AbortSignal.any([lifetime, generation.signal, delivery]),
    });
  }
  return {
    signal: lifetime,
    async enabled() {
      const auth = await request("/api/auth/session", undefined, 5000);
      if (auth?.kind !== "session" || auth.cloudHome || auth.cloudGuest) return false;
      const config = await request("/api/config", undefined, 5000);
      return config?.features?.pointAndAsk === true && current();
    },
    async list(delivery) {
      confirmed = undefined;
      generation.abort();
      const mine = new AbortController();
      generation = mine;
      recipients.clear();
      const { bots } = await request("/api/bots?messages=0", undefined, 8000, delivery);
      if (mine !== generation || !Array.isArray(bots)) throw new Error("Capture recipients changed");
      const choices = bots.filter(bot => validId(bot?.id) && typeof bot.name === "string" && (!bot.hidden || bot.defaultBot))
        .map(bot => ({
          id: bot.id, name: bot.name,
          ...(bot.chiefOfStaff && { chiefOfStaff: true }),
          ...(bot.defaultBot && { defaultBot: {} }),
          ...(validId(bot.mainThreadId) && { mainThreadId: bot.mainThreadId }),
          ...(validId(bot.threadId) && { threadId: bot.threadId }),
          tasks: Array.isArray(bot.tasks) ? bot.tasks.filter(task => validId(task?.threadId)).map(task => ({
            threadId: task.threadId,
            ...(task.quiet === true && { quiet: true }),
            ...(task.sharedChat === true && { sharedChat: true }),
            ...(task.closedBy && { closed: true }),
            ...(typeof task.archivedAt === "number" && { archived: true }),
          })) : [],
        }));
      for (const bot of choices) {
        const threads = new Set(bot.tasks.map(task => task.threadId));
        if (bot.mainThreadId) threads.add(bot.mainThreadId);
        if (bot.threadId) threads.add(bot.threadId);
        recipients.set(bot.id, threads);
      }
      return choices;
    },
    async create(botId, sendId, delivery) {
      const mine = generation;
      if (!recipients.has(botId) || typeof sendId !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(sendId)) {
        throw new Error("Invalid capture recipient");
      }
      const result = await request(`/api/bots/${botId}/tasks`, { select: false, quiet: true, sendId, title }, 15000, delivery);
      delivery?.throwIfAborted();
      if (mine !== generation || !validId(result?.task?.threadId)) throw new Error("Capture conversation unavailable");
      recipients.get(botId).add(result.task.threadId);
      return result.task.threadId;
    },
    target,
    canOpen(value, delivery) {
      return !!confirmed && confirmed.delivery === delivery && !delivery.aborted && current() &&
        value?.botId === confirmed.botId && value.threadId === confirmed.threadId;
    },
    async replies(delivery) {
      const sent = confirmed;
      if (!sent || sent.delivery !== delivery || delivery.aborted || !current()) return false;
      const status = await request(`/api/bots/${sent.botId}?messages=0`, undefined, 8000, delivery);
      if (confirmed !== sent || status?.bot?.id !== sent.botId || !Array.isArray(status.bot.tasks)) return false;
      const task = status.bot.tasks.find(each => each?.threadId === sent.threadId);
      if (!task) return false;
      const path = '/api/threads/' + sent.threadId + '/messages?limit=100';
      const visited = new Set();
      const messages = [];
      let before = "", start = -1;
      while (start < 0) {
        const page = await request(path + before, undefined, 8000, delivery);
        if (confirmed !== sent || delivery.aborted || !current() || !Array.isArray(page?.messages)) return false;
        const rows = page.messages;
        start = rows.findLastIndex(row => row?.role === "user" && row.sendId === sent.captureId);
        messages.unshift(...rows);
        if (start >= 0) break;
        const id = rows[0]?.id;
        if (!page.hasMore || !validId(id) || visited.has(id) || visited.size >= 19) return false;
        visited.add(id);
        before = "&before=" + encodeURIComponent(id);
      }
      let state = task.activity === "waiting-on-you" ? "needs-you" : task.busy ? "working" : "idle";
      const replies = [];
      for (const row of messages.slice(start + 1)) {
        if (row?.role === "user") { state = "idle"; break; }
        if (row?.role === "bot" && row.kind === "text" && typeof row.id === "string" && typeof row.text === "string") {
          replies.push({ id: row.id, text: row.text });
        }
      }
      return { state, messages: replies };
    },
    async send(draft, delivery) {
      if (!delivery || delivery.aborted) return false;
      confirmed = undefined;
      sending?.abort();
      const attempt = new AbortController();
      sending = attempt;
      try {
        const signedIn = await target(draft.botId, draft.threadId, AbortSignal.any([delivery, attempt.signal]));
        if (!signedIn || signedIn.signal.aborted) return false;
        const consent = createPointConsent({ signedIn, parent, dialog, t, attempts, remember: remembered });
        if (!await consent.send(page, draft) || signedIn.signal.aborted || !current()) return false;
        const { threadId, captureId } = attempts.last;
        confirmed = { botId: draft.botId, threadId, captureId, delivery };
        return true;
      } finally {
        if (sending === attempt) sending = undefined;
        attempt.abort();
      }
    },
  };
}

export async function signedInPoint({ page, origin, botId, threadId, selected, signal }) {
  if (![botId, threadId].every(validId)) return null;
  const session = await signedInSession({ page, origin, signal, selected: () => selected(botId, threadId) });
  if (!session) return null;
  const { lifetime, current, revoke } = session;
  function checkRecipient(matches) {
    if (matches) return;
    revoke();
    throw new Error("Capture destination changed");
  }
  async function send(target, init, type) {
    if (type === "application/json") {
      checkRecipient(target.pathname === `/api/bots/${botId}/point-destination` &&
        typeof init.body === "string" && JSON.parse(init.body)?.threadId === threadId);
    }
    if (!current() || target.origin !== origin) throw new Error("Capture destination changed");
    const request = init.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime;
    request.throwIfAborted();
    const response = await page.session.fetch(target.href, {
      method: "POST", body: init.body, signal: request, redirect: "error", cache: "no-store",
      credentials: "include", headers: { Origin: origin, "Content-Type": type },
    });
    request.throwIfAborted();
    if (!current() || response.redirected) throw new Error("Capture destination changed");
    return response;
  }
  const transport = pointTransport(origin, send);
  async function receipt(pending, requestSignal) {
    const result = await pending;
    requestSignal?.throwIfAborted();
    if (!current()) throw new Error("Capture destination changed");
    return result;
  }
  return {
    page, origin, signal: lifetime,
    fetch(url, init) {
      const target = new URL(url);
      if (target.username || target.password || target.search || target.hash ||
          !/^\/api\/bots\/[\w-]+\/point-destination$/.test(target.pathname)) throw new Error("Invalid capture target");
      return send(target, init, "application/json");
    },
    async upload(bytes, destination, requestSignal) {
      checkRecipient(destination?.botId === botId && destination.threadId === threadId);
      return receipt(transport.upload(bytes, destination, requestSignal), requestSignal);
    },
    submit(draft, requestSignal) {
      return receipt(transport.submit(draft, requestSignal), requestSignal);
    },
  };
}
