import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { PointCapture } from "@/lib/point-chat";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";
import { clipSaid } from "../../../shared/screen-pick";

const joined = (base: string, more: string) => (base.trim() ? `${base.replace(/\s+$/, "")} ${more}` : more);

/** The input's voice: the words said while a capture was drawn land on its chip and in the field, and the mic button
 * dictates into the field. */
export function usePointVoice({ bridge, captures, setWords, setCaptures }: {
  bridge: PointCardBridge;
  captures: readonly PointCapture[];
  setWords: Dispatch<SetStateAction<string>>;
  setCaptures: Dispatch<SetStateAction<PointCapture[]>>;
}) {
  const [listening, setListening] = useState(false);
  const [preparing, setPreparing] = useState<number | null>(null);
  const base = useRef<string | null>(null);
  const shown = useRef(captures);
  shown.current = captures;

  const heard = useCallback((message: PointCardMessage): boolean => {
    switch (message.kind) {
      case "words": {
        const { id } = message.value;
        const said = clipSaid(message.value.said);
        // Words heard after their capture was sent, taken off or closed belong to no message.
        if (!shown.current.some((each) => each.id === id)) return true;
        setCaptures((list) => list.map((each) => (each.id === id ? { ...each, pick: { ...each.pick, said } } : each)));
        setWords((now) => joined(now, said.text));
        return true;
      }
      case "dictation":
        if (base.current !== null && typeof message.value.text === "string" && message.value.text.trim()) {
          const start = base.current;
          setWords(joined(start, message.value.text.trim()));
        }
        return true;
      case "dictation-end":
        base.current = null;
        setListening(false);
        return true;
      case "voice-ready":
        setPreparing(message.value.percent);
        return true;
      default:
        return false;
    }
  }, [setCaptures, setWords]);

  const toggle = useCallback((words: string) => {
    if (listening) {
      bridge.dictate(false);
      return;
    }
    base.current = words;
    setListening(true);
    bridge.dictate(true);
  }, [bridge, listening]);

  const stop = useCallback(() => {
    if (base.current === null) return;
    base.current = null;
    setListening(false);
    bridge.dictate(false);
  }, [bridge]);

  return { listening, preparing, heard, toggle, stop };
}
