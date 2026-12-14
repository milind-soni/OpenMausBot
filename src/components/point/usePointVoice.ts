import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";

const joined = (base: string, more: string) => (base.trim() ? `${base.replace(/\s+$/, "")} ${more}` : more);

/** The input's voice: the words said while a capture was drawn land on its chip and in the field, and the mic button
 * dictates into the field. */
export function usePointVoice({ bridge, setWords }: {
  bridge: PointCardBridge;
  setWords: Dispatch<SetStateAction<string>>;
}) {
  const [listening, setListening] = useState(false);
  const [preparing, setPreparing] = useState<{ percent: number; megabytes: number } | null>(null);
  const base = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const heard = useCallback((message: PointCardMessage): boolean => {
    switch (message.kind) {
      case "dictation":
        if (base.current !== null && typeof message.value.text === "string" && message.value.text.trim()) {
          const start = base.current;
          setWords(joined(start, message.value.text.trim()));
        }
        return true;
      case "dictation-end":
        if (base.current !== null && message.value.code) setError(message.value.reason ?? "failed");
        base.current = null;
        setListening(false);
        return true;
      case "voice-error":
        setError(message.value.reason);
        return true;
      case "voice-ready":
        setPreparing(message.value.percent === null ? null : { percent: message.value.percent, megabytes: message.value.megabytes ?? 0 });
        return true;
      default:
        return false;
    }
  }, [setWords]);

  const toggle = useCallback((words: string) => {
    if (listening) {
      bridge.dictate(false);
      return;
    }
    setError(null);
    base.current = words;
    setListening(true);
    bridge.dictate(true);
  }, [bridge, listening]);

  const stop = useCallback(() => {
    setError(null);
    if (base.current === null) return;
    base.current = null;
    setListening(false);
    bridge.dictate(false);
  }, [bridge]);

  return { listening, preparing, error, heard, toggle, stop };
}
