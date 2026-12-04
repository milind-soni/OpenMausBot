// Pure: callers see a refused event as `next.state === prev`. Cursor samples and key state stay out; later code turns them into events.

export const OFF = Object.freeze({ kind: "off" });

const session = (state) => ({ botId: state.botId, home: state.home });

function apply(state, event) {
  const { kind } = state;
  switch (event.type) {
    case "stop":
      return kind === "off" || kind === "flying-home" ? state : { ...session(state), kind: "flying-home" };
    case "arrived":
      if (kind === "flying-out") return { ...state, kind: "following" };
      return kind === "flying-home" ? OFF : state;
    case "pointStart":
      return kind === "following" || kind === "replying" || kind === "needs-you" ? { ...session(state), kind: "pointing" } : state;
    case "released":
      return kind === "pointing" ? { ...session(state), kind: "sending" } : state;
    case "posted":
      return kind === "sending" ? { ...session(state), kind: "replying", threadId: event.threadId } : state;
    case "reply":
      return kind === "needs-you" ? { ...state, kind: "replying" } : state;
    case "needsYou":
      return kind === "replying" ? { ...state, kind: "needs-you" } : state;
    case "done":
      return kind === "replying" || kind === "needs-you" ? { ...session(state), kind: "following" } : state;
    case "recordStart":
      return kind === "following" ? { ...state, kind: "recording" } : state;
    case "recordStop":
      return kind === "recording" ? { ...state, kind: "sending" } : state;
    case "error":
      if (kind === "flying-out") return OFF;
      return kind === "pointing" || kind === "sending" || kind === "replying" || kind === "needs-you" || kind === "recording"
        ? { ...session(state), kind: "following" }
        : state;
    default:
      return state;
  }
}

export function transition(state, event) {
  if (event.type === "start") {
    const flyingOut = { kind: "flying-out", botId: event.botId, home: event.home };
    if (state.kind === "off" || state.kind === "flying-home") return { state: flyingOut, leaving: null };
    if (state.botId === event.botId) return { state, leaving: null };
    return { state: flyingOut, leaving: state.botId };
  }
  return { state: apply(state, event), leaving: null };
}
