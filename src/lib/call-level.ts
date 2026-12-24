import { useEffect, useState } from "react";

import { onSpeechLevel } from "./fish-speech";
import { recordsClips, type speechBridge } from "./speech";

/** How loud the person is, 0 to 1, for a call's level meter. The page's recorder measures the microphone; the desktop
 * apps' speech helpers report words, not levels, so there the meter rises with each change in what is heard. */
export function useCallLevel(bridge: ReturnType<typeof speechBridge>, heard: string, active: boolean): number {
  const [level, setLevel] = useState(0);
  const measured = recordsClips(bridge);
  useEffect(() => {
    if (!measured) return;
    if (!active) { setLevel(0); return; }
    return onSpeechLevel((rms) => setLevel(Math.min(1, rms * 20)));
  }, [measured, active]);
  useEffect(() => {
    if (measured || !active || !heard) return;
    setLevel(1);
    const settle = setTimeout(() => setLevel(0.2), 350);
    return () => clearTimeout(settle);
  }, [measured, active, heard]);
  return active && (measured || heard) ? level : 0;
}
