import { useLayoutEffect, useRef } from "react";
import { currentCall, endCall } from "./call";
import { t } from "./i18n";
import { meetingHeard } from "./meeting";
import { randomUuid } from "./random-uuid";
import { callSpeechEndNote } from "./speech";
import type { Action } from "@/state/store";

type RoomSpeech = NonNullable<Window["ogb"]>["roomSpeech"];

const MIC_REASONS: ReadonlySet<string> = new Set(["helper-build-failed", "dictation-disabled", "speech-not-authorized", "speech-language-missing", "speech-unavailable"]);

/** What a call that closes by itself says, from the reason the Mac app gives (electron/room-speech-session.mjs). Null when
 * the person ended it or the app has already said why. An older app gives no reason. */
export function callEndedNote(reason: string | undefined, started: boolean): string | null {
  if (reason === "person" || reason === "told") return null;
  if (reason === "connection") return t("call.turns.noConnection");
  if (reason === "approval") return t("call.turns.notApproved");
  if (reason === "microphone") return t("call.turns.dictationStopped");
  if (reason && MIC_REASONS.has(reason)) return t(callSpeechEndNote(reason));
  return t(started ? "call.turns.endedByItself" : "call.turns.didNotStart");
}

export function useRoomSpeech(
  api: RoomSpeech, room: string, thread: string, listening: boolean, endpointMs: { readonly current: number },
  note: (message: string | null) => void, dispatch: (action: Action) => void, direct = false, meetingId?: string,
) {
  const request = useRef<((enabled: boolean) => void) | null>(null);
  const tell = useRef(dispatch);
  tell.current = dispatch;
  useLayoutEffect(() => {
    if (!api) return;
    const key = randomUuid();
    let closed = false;
    let ready = false;
    let wanted = false;
    let started = false;
    let generation = 0;
    const valid = () => !closed && currentCall() === room;
    const end = (reason?: string) => {
      if (!valid()) return;
      const message = callEndedNote(reason, ready);
      endCall(room);
      if (message) tell.current({ type: "error", message });
    };
    const update = (enabled: boolean) => {
      wanted = enabled;
      if (!ready || !valid() || started === enabled) return;
      started = enabled;
      const mine = ++generation;
      const action = enabled ? api.listen(key, endpointMs.current) : api.pause(key);
      const failed = () => { if (generation === mine) end(); };
      void action.then(ok => { if (!ok) failed(); }, failed);
    };
    request.current = update;
    const unsubscribe = api.subscribe(key, (status, reason) => {
      if (!valid()) return;
      if (status === "ended") return end(reason);
      started = false;
      note(status === "busy" ? t(direct ? "call.turns.repeatBusy" : "call.group.repeatBusy") : status === "address" ? t("call.group.sayName") : null);
      update(wanted);
    });
    // StrictMode can dispose a newly mounted call before the user gesture reaches main.
    queueMicrotask(() => {
      if (!valid()) return;
      void api.begin(key, room, thread, direct, meetingId).then(ok => {
        if (!valid()) return;
        if (!ok) return end();
        ready = true;
        if (meetingId) meetingHeard(meetingId);
        update(wanted);
      }, () => end());
    });
    return () => {
      closed = true;
      request.current = null;
      unsubscribe();
      void api.stop(key).catch(() => {});
    };
  }, [api, room, thread, endpointMs, note, direct, meetingId]);

  useLayoutEffect(() => {
    request.current?.(listening);
  }, [api, room, thread, listening, endpointMs, note, direct, meetingId]);
}
