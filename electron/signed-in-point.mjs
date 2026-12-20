import { pointTransport } from "./desktop-companion-client.mjs";
import { signInChanged, snapshotSignIns } from "./place-sign-in.mjs";

export async function signedInPoint({ page, origin, selected, signal }) {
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
  async function send(target, init, type) {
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
  return {
    page, origin, signal: lifetime,
    fetch(url, init) {
      const target = new URL(url);
      if (target.username || target.password || target.search || target.hash ||
          !/^\/api\/bots\/[\w-]+\/point-destination$/.test(target.pathname)) throw new Error("Invalid capture target");
      return send(target, init, "application/json");
    },
    ...pointTransport(origin, send),
  };
}
