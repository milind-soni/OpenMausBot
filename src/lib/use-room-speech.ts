import { useLayoutEffect, useRef } from "react";
import { currentCall, endCall } from "./call";
import { t } from "./i18n";
import { randomUuid } from "./random-uuid";

type RoomSpeech = NonNullable<Window["ogb"]>["roomSpeech"];

export function useRoomSpeech(
  api: RoomSpeech, room: string, thread: string, listening: boolean, endpointMs: { readonly current: number },
  note: (message: string | null) => void, direct = false, meetingId?: string,
) {
  const request = useRef<((enabled: boolean) => void) | null>(null);
  useLayoutEffect(() => {
    if (!api) return;
    const key = randomUuid();
    let closed = false;
    let ready = false;
    let wanted = false;
    let started = false;
    let generation = 0;
    const valid = () => !closed && currentCall() === room;
    const end = () => { if (valid()) endCall(room); };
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
    const unsubscribe = api.subscribe(key, status => {
      if (!valid()) return;
      if (status === "ended") return end();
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
        update(wanted);
      }, end);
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
