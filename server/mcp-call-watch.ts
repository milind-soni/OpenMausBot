import { readBoundedJson } from "./drivers/openai-chat-fetch.ts";

/** How a call under way stands: "ended" when its turn is over, "person" when somebody took the computer since. */
export type CallStanding = "on" | "ended" | "person";

/** The query of the control address that only asks how a call stands: `running` is when the agent sent the call, `takes` the
 * count its own check was given. */
export const RUNNING_CALL_PARAM = "running";

export const WATCH_EVERY_MS = 1_000;
/** An app that says nothing this long is gone or stuck, and a call nobody could stop any more is ended. */
export const WATCH_SILENT_MS = 30_000;
const ASK_TIMEOUT_MS = 5_000;

export interface WatchedCall {
  arrivedAt: number;
  takes?: number;
}

/** Asks the app how a call stands; null when it gave no answer. A 401 says the turn's leave is over. */
export function createStandingClient(control: { url: string; token: string }, fetchImpl: typeof fetch = fetch) {
  return async (call: WatchedCall): Promise<CallStanding | null> => {
    try {
      const url = new URL(control.url);
      url.searchParams.set(RUNNING_CALL_PARAM, String(call.arrivedAt));
      if (call.takes !== undefined) url.searchParams.set("takes", String(call.takes));
      const response = await fetchImpl(url.href, { headers: { authorization: `Bearer ${control.token}` }, signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return response.status === 401 ? "ended" : null;
      }
      const { standing } = await readBoundedJson(response, 1_024) as { standing?: unknown };
      return standing === "on" || standing === "ended" || standing === "person" ? standing : null;
    } catch {
      return null;
    }
  };
}

/** Asks about the running call once a second and stops it when it may not go on. No timer runs while no call does. */
export function createCallWatch(options: {
  ask: (key: string) => Promise<CallStanding | null>;
  stop: (key: string, standing: CallStanding | null) => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watched = 0;
  return (key: string | undefined): void => {
    clearTimeout(timer);
    const mine = ++watched;
    if (key === undefined) return;
    let heardAt = Date.now();
    const look = async () => {
      const standing = await options.ask(key);
      if (watched !== mine) return;
      if (standing !== null) heardAt = Date.now();
      if (standing === "on" || (standing === null && Date.now() - heardAt < WATCH_SILENT_MS)) {
        timer = setTimeout(look, WATCH_EVERY_MS);
        return;
      }
      options.stop(key, standing);
    };
    timer = setTimeout(look, WATCH_EVERY_MS);
  };
}
