import type { AcpLink } from "./host.ts";
import type { AcpSupport } from "./support.ts";

export async function restoreAcpSession(
  support: Pick<AcpSupport, "resumeMethod" | "resumeFallback">,
  init: { agentCapabilities?: { sessionCapabilities?: { resume?: unknown } } } | null,
  send: (method: "session/resume" | "session/load") => Promise<unknown>,
): Promise<unknown> {
  if (support.resumeMethod !== "resume") return send("session/load");
  if (support.resumeFallback !== "load") return send("session/resume");
  const resume = init?.agentCapabilities?.sessionCapabilities?.resume;
  if (resume === true || (resume !== null && typeof resume === "object" && !Array.isArray(resume))) {
    try {
      return await send("session/resume");
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== -32601) throw error;
    }
  }
  return send("session/load");
}

/** Sends a session/load and settles with its answer or, given `quietMs`, once the agent has replayed updates of
 * `sessionId` and then sent none for that long, for an agent that can leave the load unanswered after its replay. A load
 * that replays nothing waits for its answer, up to the request's own timeout. `receive` hears the answer, or `replayed()`
 * when the replay went quiet first; a later answer or failure is dropped. */
export function loadUntilReplayQuiet(load: {
  link: Pick<AcpLink, "onUpdate">;
  sessionId: string;
  quietMs: number | undefined;
  send: (receive: (result: any) => void) => Promise<unknown>;
  receive: (result: any) => void;
  replayed: () => any;
}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      if (load.link.onUpdate === heard) load.link.onUpdate = null;
    };
    const heard = (params: any) => {
      if (settled || params?.sessionId !== load.sessionId) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish();
        load.receive(load.replayed());
        resolve();
      }, load.quietMs);
    };
    if (load.quietMs) load.link.onUpdate = heard;
    load.send((result) => { if (!settled) load.receive(result); }).then(
      () => { if (!settled) { finish(); resolve(); } },
      (error) => { if (!settled) { finish(); reject(error); } },
    );
  });
}
