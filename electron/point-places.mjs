import { randomBytes } from "node:crypto";
import { signedInPicker } from "./signed-in-point.mjs";
import { signInChanged, snapshotSignIns } from "./place-sign-in.mjs";
import { cloudPageSenderAllowed } from "./cloud-home.mjs";
import { POINT_AND_ASK_UNAVAILABLE } from "./point-main.mjs";

// A saved address or a server designated as home is not proof of ownership.
function destination({ account, active, page, paired }, remote, away) {
  if (remote()) {
    if (active || !paired?.signal || paired.signal.aborted || !page || page.isDestroyed?.()) return null;
    try {
      const frame = page.mainFrame;
      const url = new URL(frame.url);
      if (url.origin !== paired.origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url.origin) || url.pathname !== "/") return null;
      return { paired, connection: paired.signal, origin: url.origin, page, frame };
    } catch { return null; }
  }
  if (!active) return away() ? null : { local: true };
  const origin = account?.homeTarget()?.origin;
  const owner = account?.state()?.account?.id;
  if (!page || page.isDestroyed?.()) return null;
  try {
    const frame = page.mainFrame;
    const url = new URL(frame.url);
    if (url.protocol !== "https:" || url.origin !== active.origin || url.pathname !== "/") return null;
    if (active.origin === origin) return owner ? { origin, owner, page, frame } : null;
    if (active.kind === "remote" && active.id) return { server: active.id, origin: url.origin, page, frame };
  } catch {}
  return null;
}

function same(a, b) {
  return a === b || Boolean(a && b && a.server === b.server && a.selection === b.selection && a.paired === b.paired && a.connection === b.connection && a.local === b.local && a.owner === b.owner && a.origin === b.origin && a.frame === b.frame && a.page === b.page);
}

/** One pointer helper and one panel per destination. Leaving it retires the whole pair, including pending pictures. */
export function createPointPlaces({ here, remote, away, origin, pickerOptions, request, cloudFetch, cookies, make, openLink, reveal, unavailable, changed: menuChanged = () => {} }) {
  let current = null, closed = false;
  const read = () => {
    const place = here();
    if (place.selection === null || place.selection?.aborted) return null;
    const target = destination(place, remote, away);
    if (target?.server && !place.selection) return null;
    return target && { ...target, selection: place.selection };
  };
  const live = run => !closed && current === run && same(run.target, read());

  function retire() {
    const old = current;
    current = null;
    old?.abort.abort();
    const wasRunning = old?.point?.running?.() === true;
    old?.point?.close();
    if (wasRunning) menuChanged(); // the app's menu drops "Point at something"
  }

  async function connect(run) {
    const { target } = run;
    const available = () => live(run);
    function openRemote(link) {
      if (!available()) return;
      target.frame.send("chat:open", link);
      reveal();
    }
    const fetchJson = async (path, init = {}) => {
      if (!available()) throw new Error("Show and tell destination changed");
      const result = await cloudFetch(target.origin + path, {
        ...init, credentials: "include", cache: "no-store", redirect: "error",
        headers: { ...init.headers, accept: "application/json", origin: target.origin },
        signal: AbortSignal.any([run.abort.signal, init.signal ?? AbortSignal.timeout(5000)]),
      });
      if (!result.ok || result.redirected) throw new Error("My Cloud is unavailable");
      return result.json();
    };
    const owner = async () => {
      const session = await fetchJson("/api/auth/session");
      return available() && session?.kind === "session" && session.cloudHome === true && !session.team && !session.teamSignIn &&
        !session.cloudGuest && Array.isArray(session.scopes) && session.scopes.includes("admin");
    };
    try {
      if (target.local) {
        run.point = make({ origin, available, request, openLink });
        run.point.start();
        return;
      }
      if (target.paired) {
        if (!await target.paired.pointEnabled(run.abort.signal) || !available()) return;
        run.point = make({
          origin: () => target.origin, available, pairedTarget: target,
          openLink: openRemote,
        });
        run.point.start(false);
        return;
      }
      if (target.server) {
        const picker = await signedInPicker({
          ...pickerOptions?.(), page: target.page, origin: target.origin, selected: available, signal: run.abort.signal,
        });
        if (!picker || !available()) return;
        picker.signal.addEventListener("abort", () => { if (current === run) retire(); }, { once: true });
        if (!await picker.enabled() || !available()) return;
        run.scope = randomBytes(32).toString("hex");
        run.point = make({ origin, available, openLink: openRemote, paired: { scope: run.scope, picker } });
        run.point.start(false);
        return;
      }
      const signedIn = await cookies.get({ url: target.origin });
      if (!available()) return;
      run.signIns = snapshotSignIns(signedIn);
      if (!await owner()) return;
      const config = await fetchJson("/api/config");
      if (!available() || typeof config?.features?.pointAndAsk !== "boolean") return;
      run.point = make({
        origin: () => target.origin, available, cloudPage: target.page,
        openLink: openRemote,
        async request(path, init) {
          if (path !== "/api/config" || init.method !== "PATCH" || !await owner()) throw new Error("My Cloud is unavailable");
          const saved = await fetchJson(path, init);
          return { ok: available() && saved?.features?.pointAndAsk === JSON.parse(init.body).features.pointAndAsk };
        },
      });
      run.point.start(config.features.pointAndAsk);
    } catch {
      if (current === run) { run.point?.close(); run.point = null; }
    }
  }

  function sync() {
    if (closed) return;
    const target = read();
    if (current && same(current.target, target)) return current.ready;
    retire();
    if (!target) return;
    const run = { target, abort: new AbortController(), point: null };
    current = run;
    for (const signal of [target.selection, target.connection]) {
      signal?.addEventListener("abort", () => { if (current === run) retire(); }, { once: true, signal: run.abort.signal });
    }
    run.ready = connect(run).finally(() => { run.ready = null; });
    return run.ready;
  }

  function changed(_event, cookie, cause, removed) {
    if (current?.target.paired || current?.target.server) return;
    const origin = current?.target.origin;
    if (!origin || !signInChanged(origin, current.signIns, cookie, cause, removed)) return;
    retire();
    void sync();
  }
  cookies?.on("changed", changed);
  return {
    sync,
    navigating() { if (current?.target.origin) retire(); },
    allowsPicker(event) {
      const target = destination(here(), remote, away);
      return !closed && Boolean(target?.server) && event?.sender === target.page && event.senderFrame === target.frame;
    },
    allows(event) {
      const target = read();
      return !closed && !target?.server && Boolean(target?.origin) && cloudPageSenderAllowed(event, {
        contents: target.page, homeOrigin: target.origin, activeOrigin: target.origin,
      });
    },
    local: () => read()?.local === true,
    async state() {
      if (current && !current.ready && !current.point) retire();
      const ready = sync(), run = current;
      if (!run) return POINT_AND_ASK_UNAVAILABLE;
      await ready;
      if (!live(run)) return POINT_AND_ASK_UNAVAILABLE;
      if (run.target.paired || run.target.server) return run.point ? { ...run.point.state(), paired: true, pointScope: run.scope ?? run.target.paired.pointScope } : POINT_AND_ASK_UNAVAILABLE;
      return run.point?.state() ?? { ...POINT_AND_ASK_UNAVAILABLE, available: true };
    },
    async set(enabled, scope) {
      const run = current;
      if (!run || !live(run)) return POINT_AND_ASK_UNAVAILABLE;
      await run.ready;
      if (!live(run)) return POINT_AND_ASK_UNAVAILABLE;
      const expected = run.scope ?? run.target.paired?.pointScope;
      if (scope !== expected || ((run.target.server || run.target.paired) && !expected)) return POINT_AND_ASK_UNAVAILABLE;
      if (run.target.local) return run.point.set(enabled);
      if (run.saving) return run.saving;
      try {
        if (run.point) {
          run.saving = run.point.set(enabled).then(state => {
            if (!live(run)) return POINT_AND_ASK_UNAVAILABLE;
            return expected ? { ...state, paired: true, pointScope: expected } : state;
          });
          return await run.saving;
        }
      } catch {
        if (!live(run)) return POINT_AND_ASK_UNAVAILABLE;
      } finally {
        run.saving = null;
      }
      retire();
      unavailable();
      return POINT_AND_ASK_UNAVAILABLE;
    },
    refresh() {
      if (current?.target.local && live(current)) current.point.refresh();
      else void sync();
    },
    syncPermissionPrompts: () => current?.point?.syncPermissionPrompts?.(),
    cancel: () => current?.point?.cancel(),
    menuAction() {
      const run = current;
      if (!run || !live(run) || !run.point?.running?.()) return null;
      return () => {
        if (live(run) && run.point?.running?.()) run.point.pointAt();
      };
    },
    close() {
      closed = true;
      cookies?.off("changed", changed);
      retire();
    },
  };
}
