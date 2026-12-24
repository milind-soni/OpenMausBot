import { randomUUID } from "node:crypto";
import { createRoomSpeechConsent } from "./room-speech-consent.mjs";

/** Per selected desktop page. No speech data goes to a renderer, including on failure. */
export function createRoomSpeechSession({ page, selected, speech, paired, fetch, approve, confirm, indicator, notify }) {
  let active;
  function stop() {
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
      state.dismiss?.();
      notify("ended");
    }
    const gate = createRoomSpeechConsent({
      fetch, paired, stop: close,
      confirm: (detail, signal) => {
        state.detail = detail;
        return selected() && confirm(detail, signal);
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
        state.grant = await approve(call, fetch);
        if (!state.grant || !await call.check() || !call.current() || !selected() || speech.busy()) {
          call.stop();
          return false;
        }
      }
      state.dismiss = indicator(state.detail, call.stop);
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
      const end = () => {
        if (mine() && turn.owner) call.stop();
      };
      turn.owner = { transcript, replaced: end, end };
      speech.start(turn.owner, { endpointMs: Number.isFinite(endpointMs) ? endpointMs : 1200 });
      return mine();
    } catch {
      call.stop();
      return false;
    }
  }

  return { begin, listen, pause, stop };
}
