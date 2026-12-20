import { pointTransport } from "./desktop-companion-client.mjs";
import { signInChanged, snapshotSignIns } from "./place-sign-in.mjs";

export async function signedInPoint({ page, origin, botId, threadId, selected, signal }) {
  if (![botId, threadId].every(id => typeof id === "string" && /^[\w-]+$/.test(id))) return null;
  if (!signal || signal.aborted || !selected(botId, threadId) || !URL.canParse(origin) ||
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
    if (!lifetime.aborted && selected(botId, threadId) && appFrame() === frame) return true;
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
