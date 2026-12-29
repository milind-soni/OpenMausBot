// Node's fetch gives up on an answer whose headers take more than 5 minutes, or whose body pauses that long (undici's
// headersTimeout and bodyTimeout), whatever the request's own signal allows. A request that answers only once its work is
// done (a backup made or opened in one request) needs as long as its caller gives it. This app ships no undici of its own,
// so the waits are set per request on the dispatcher fetch already uses (undici shares it across copies by this symbol).

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
/** The longest Node's fetch waits for an answer's headers, or between its body's parts, unless told otherwise. */
export const FETCH_WAITS_MS = 300_000;

/** A `dispatcher` for Node's fetch that waits up to `ms` for headers and between body parts, through fetch's own dispatcher. */
export function patientDispatcher(ms) {
  return {
    dispatch(options, handler) {
      const shared = globalThis[GLOBAL_DISPATCHER];
      if (!shared) throw new Error("This app's network layer is not ready.");
      return shared.dispatch({ ...options, headersTimeout: ms, bodyTimeout: ms }, handler);
    },
  };
}

/** `init`'s fields for a request that may take `ms`: a dispatcher that waits that long once it is past fetch's own waits. */
export const patience = (ms) => (ms > FETCH_WAITS_MS ? { dispatcher: patientDispatcher(ms) } : {});
