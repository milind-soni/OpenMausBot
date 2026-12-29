import type { ClientRequest, IncomingMessage } from "node:http";

/** `http.request` has no deadline of its own. The harness gets `ms` to send its answer's headers, counted from the end
 * of the device's request: a long upload is not the harness being slow. The same limit ends an upload that stops
 * arriving. `upload` is a request that may carry a body; call before it is piped anywhere. */
export function answerDeadline(upstream: ClientRequest, ms: number, upload?: IncomingMessage): { timedOut(): boolean; clear(): void } {
  let state: "waiting" | "timed out" | "cleared" = "waiting";
  const timer = setTimeout(() => {
    state = "timed out";
    upstream.destroy(new Error("the harness sent no response headers"));
  }, ms);
  timer.unref?.();
  // Only while waiting: `refresh` would bring a cleared timer back and cut off an answer that came before the upload's end.
  const again = () => void (state === "waiting" && timer.refresh());
  upload?.on("data", again);
  upload?.on("end", again);
  return {
    timedOut: () => state === "timed out",
    clear: () => {
      if (state === "waiting") state = "cleared";
      clearTimeout(timer);
    },
  };
}
