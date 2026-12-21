import { randomUUID } from "node:crypto";
import { routeSpokenGroupMessage } from "./spoken-group.mjs";
import { createRoomSpeechConsent } from "./room-speech-consent.mjs";

/** Per selected desktop page. No speech data goes to a renderer, including on failure. */
export function createRoomSpeechSession({ page, selected, speech, paired, fetch, confirm, indicator, notify }) {
  let active;
  function stop() {
    active?.gate.stop();
  }

  async function begin(id, threadId, callId) {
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
    const call = await gate.begin(page, id, threadId, callId);
    if (active !== state) return false;
    if (!call || !call.current() || !selected() || speech.busy()) {
      gate.stop();
      close();
      return false;
    }
    try {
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
        const { text, addressed } = call.callId
          ? { text: line.text.trim(), addressed: true }
          : routeSpokenGroupMessage(line.text, call.members);
        if (!text) return call.stop();
        if (!await check() || !valid()) return;
        if (call.mentionsOnly && !addressed) {
          state.turn = null;
          notify("address");
          return;
        }
        const response = await fetch(call.endpoint, {
          method: "POST", redirect: "error", signal: call.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, threadId: call.threadId, audience: call.audience, ...(call.callId ? { callId: call.callId, sendId: randomUUID() } : {}) }),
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
