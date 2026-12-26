import { randomUUID } from "node:crypto";
import { createRoomSpeechConsent } from "./room-speech-consent.mjs";

const micCode = value => typeof value === "string" && /^[a-z]+(?:-[a-z]+){0,5}$/.test(value) ? value : "microphone";

/** While the microphone is open with no approval stream to end the call, the server is asked this often whether it still
 * may be: a device removed elsewhere stops listening here. */
export const LIVE_CHECK_MS = 10_000;

/** Per selected desktop page. No speech data goes to a renderer, including on failure: a call that ends says only why, as
 * "person", "told", "approval", "connection", "signed-out", "microphone" or the speech helper's own code.
 * `approve` resolves to a grant, or to true where the server takes this session's speech with no approved Mac. */
export function createRoomSpeechSession({ page, selected, speech, paired, fetch, approve, confirm, indicator, notify }) {
  let active;
  function stop(why) {
    if (active) active.why ??= why;
    active?.gate.stop();
  }

  async function begin(id, threadId, callId, meetingId) {
    stop();
    if (!selected() || speech.busy()) return false;
    const state = {};
    function close() {
      if (active !== state) return;
      active = undefined;
      const owner = state.turn?.owner;
      if (owner) speech.stop(owner);
      clearInterval(state.watch);
      state.dismiss?.();
      notify("ended", state.why ?? (state.approving ? "approval" : undefined));
    }
    const gate = createRoomSpeechConsent({
      fetch, paired, stop: close,
      confirm: async (detail, signal) => {
        state.detail = detail;
        if (!selected()) return false;
        const allowed = await confirm(detail, signal);
        if (allowed !== true && !signal.aborted) state.why ??= "person";
        return allowed;
      },
    });
    state.gate = gate;
    active = state;
    const call = await gate.begin(page, id, threadId, callId, meetingId);
    if (active !== state) return false;
    if (!call || !call.current() || !selected() || speech.busy()) {
      gate.stop();
      close();
      return false;
    }
    try {
      if (approve) {
        state.approving = true;
        const approval = await approve(call, fetch);
        if (approval === true) watch(state, call);
        else state.grant = approval;
        state.approving = !approval;
        if (!approval || !await call.check() || !call.current() || !selected() || speech.busy()) {
          call.stop();
          return false;
        }
      }
      state.dismiss = indicator(state.detail, () => stop("person"));
      if (typeof state.dismiss !== "function" || !call.current()) {
        call.stop();
        return false;
      }
      state.call = call;
      return true;
    } catch {
      call.stop();
      return false;
    }
  }

  function watch(state, call) {
    let asking = false;
    state.watch = setInterval(() => {
      if (!state.turn?.owner) return;
      if (asking) return call.stop();
      asking = true;
      void call.check().finally(() => { asking = false; });
    }, LIVE_CHECK_MS);
    state.watch.unref?.();
  }

  function pause() {
    const turn = active?.turn;
    if (turn) {
      active.turn = null;
      if (turn.owner) speech.stop(turn.owner);
    }
    return true;
  }

  async function listen(endpointMs) {
    const state = active;
    if (!state?.call || state.turn) return false;
    const { call } = state;
    const turn = {};
    state.turn = turn;
    const mine = () => active === state && state.turn === turn;
    const valid = () => mine() && call.current() && selected();
    async function check() {
      if (valid() && await call.check() && valid()) return true;
      if (mine()) call.stop();
      return false;
    }
    async function transcript(line) {
      if (!mine() || !turn.owner) return;
      if (line.error) state.why ??= micCode(line.error);
      if (line.error || !valid()) return call.stop();
      if (line.partial !== false) return;
      const owner = turn.owner;
      turn.owner = null;
      speech.stop(owner);
      try {
        const text = line.text.trim();
        if (!text) return call.stop();
        if (!await check() || !valid()) return;
        const response = await fetch(call.endpoint, {
          method: "POST", redirect: "error", signal: call.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, grant: state.grant, threadId: call.threadId, audience: call.audience, ...(call.callId ? { callId: call.callId, sendId: randomUUID() } : { meetingId: call.meetingId }) }),
        });
        const busy = response.status === 409 && (await response.json()).code === "speech_busy";
        const unconfirmed = call.callId && response.status === 202 && (await response.json()).unconfirmed !== false;
        if (!mine()) return;
        if (unconfirmed || !valid() || response.redirected || (!busy && response.status !== 202)) return call.stop();
        state.turn = null;
        notify(busy ? "busy" : "sent");
      } catch {
        if (mine()) call.stop();
      }
    }
    try {
      if (!await check() || !valid() || speech.busy()) {
        if (mine()) call.stop();
        return false;
      }
      const end = info => {
        if (!mine() || !turn.owner) return;
        state.why ??= micCode(info?.reason);
        call.stop();
      };
      turn.owner = { transcript, replaced: () => end(), end };
      speech.start(turn.owner, { endpointMs: Number.isFinite(endpointMs) ? endpointMs : 1200 });
      return mine();
    } catch {
      call.stop();
      return false;
    }
  }

  return { begin, listen, pause, stop };
}
