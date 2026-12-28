interface SpeechState {
  busy: boolean;
  request?: { generation: string; stopped?: boolean };
  turn?: string;
  /** The newest turn dispatched in this conversation; it stays after that turn ends. */
  dispatched?: string;
}

export function refuseSpeech(): never {
  throw Object.assign(new Error("speech could not be delivered immediately"), { status: 409, code: "speech_busy" });
}

/** Pin the request before the send sequencer and engine discovery can yield. */
export function captureSpeechTarget(read: () => SpeechState, allowed: () => boolean) {
  const { busy, request, turn, dispatched } = read();
  const generation = request?.generation;
  return {
    check() {
      const now = read();
      if (!allowed() || now.busy !== busy || now.request !== request || now.turn !== turn || now.dispatched !== dispatched ||
          request?.generation !== generation || request?.stopped) refuseSpeech();
      if (busy) {
        if (!turn || !request) refuseSpeech();
        return "steer";
      }
      if (request || turn) refuseSpeech();
      return "start";
    },
  };
}
