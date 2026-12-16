import { useEffect, useState } from "react";

let asked: Promise<boolean> | null = null;

/** Whether this Mac's app can hear speech with a local model (Apple Silicon): asked of the app once per page. */
export function useLocalVoiceAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    const bridge = typeof window === "undefined" ? undefined : window.ogb?.pointAndAsk?.voice;
    if (!bridge) return;
    asked ??= bridge("state").then((state) => state?.available === true, () => false);
    void asked.then((yes) => { if (live) setAvailable(yes); });
    return () => { live = false; };
  }, []);
  return available;
}
