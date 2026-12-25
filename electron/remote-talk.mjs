import { cloudSpeechSession } from "./speech-enrollment.mjs";
import { approveSpeech } from "./speech-approval.mjs";
import { signedInSession } from "./signed-in-point.mjs";
import { createQuickAskConsent } from "./room-speech-consent.mjs";
import { createTalkServer } from "./talk-server.mjs";

export function talkTarget({ active, page, paired, selection, account }, remote) {
  if (!selection || selection.aborted || !page || page.isDestroyed()) return null;
  try {
    const frame = page.mainFrame;
    const { origin, pathname } = new URL(frame.url);
    if (pathname !== "/") return null;
    if (remote) {
      if (active || typeof paired?.approveSpeech !== "function" || !paired.signal || paired.signal.aborted || paired.origin !== origin ||
          !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !paired.pointScope) return null;
      return { paired, origin, page, frame, selection, key: "paired:" + paired.pointScope };
    }
    if (active?.kind !== "remote" || !active.id || origin !== active.origin ||
        !origin.startsWith("https://") || origin === account?.homeTarget()?.origin) return null;
    return { origin, page, frame, selection, key: JSON.stringify(["remote", active.id, origin]) };
  } catch { return null; }
}

export function remoteTalk({ target, read, prefs, enrolledMac, parent, dialog, t, changed }) {
  const { page, frame, paired, selection, origin, key } = target;
  const abort = new AbortController();
  const valid = () => {
    const now = read();
    return !abort.signal.aborted && now?.selection === selection && now.page === page &&
      now.frame === frame && now.paired === paired && now.key === key;
  };
  const cancel = () => abort.abort();
  abort.signal.addEventListener("abort", changed, { once: true });
  for (const signal of [selection, paired?.signal]) {
    signal?.addEventListener("abort", cancel, { once: true, signal: abort.signal });
  }
  const check = () => {
    if (!valid()) throw new Error("Quick asks destination changed");
  };
  async function connect() {
    if (!paired) {
      const session = await signedInSession({ page, origin, selected: valid, signal: abort.signal });
      if (!session || session.lifetime.aborted) throw new Error("Sign in required");
      session.lifetime.addEventListener("abort", cancel, { once: true });
    }
    check();
    async function request(route, init = {}) {
      check();
      const signal = init.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal;
      const response = await page.session.fetch(origin + route, {
        ...init, signal, redirect: "error", cache: "no-store", credentials: "include",
        headers: { ...init.headers, Origin: origin },
      });
      check();
      if (response.redirected) throw new Error("Unexpected redirect");
      return response;
    }
    if (!paired) {
      const response = await request("/api/auth/session");
      const auth = response.ok && await response.json();
      if (auth?.kind !== "session" || auth.cloudGuest || (auth.cloudHome && (!enrolledMac || !cloudSpeechSession(auth)))) throw new Error("Invalid session");
    }
    const submit = createQuickAskConsent({
      page, paired, signedIn: paired ? undefined : { page, origin, signal: abort.signal },
      dialog, parent, t,
      approve: paired ? (call, line) => paired.approveSpeech?.(call, line) : enrolledMac ? async (call, line) => {
        function deviceRequest(url, init) {
          const path = new URL(url);
          if (path.origin !== origin || !/^\/api\/(auth\/session|speech\/devices\/(begin|finish|status|challenge|confirm))$/.test(path.pathname)) {
            throw new Error("Invalid approval route");
          }
          return request(path.pathname, init);
        }
        const mac = await enrolledMac(origin, call, deviceRequest);
        return approveSpeech(mac, call, deviceRequest, line);
      } : undefined,
      fetch: (url, init) => {
        check();
        const path = new URL(url);
        if (path.origin !== origin || !/^\/api\/bots\/[\w-]+\/speech$/.test(path.pathname)) throw new Error("Invalid speech route");
        return paired ? paired.fetch(url, init) : request(path.pathname, init);
      },
    });
    return createTalkServer({ request, prefs, serverKey: () => key, checkDestination: check, submit });
  }
  let ready;
  return {
    abort, valid, frame,
    server: {
      async prepare() {
        ready ??= connect().catch(error => {
          ready = undefined;
          throw error;
        });
        return (await ready).prepare();
      },
      ask: async input => (await ready).ask(input),
    },
  };
}
