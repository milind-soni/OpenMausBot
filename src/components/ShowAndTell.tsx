import { useCallback, useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { rememberPointBot } from "@/lib/point-chat";

/** How long the gesture's hint stays beside the + after Show and tell is chosen. */
const HINT_MS = 6_000;

/**
 * Show and tell in the composer's +: on this Mac app's own page, where it can run (the bridge says so; a remote page,
 * another system or a computer whose bots moved has no such entry). Choosing it while it is off turns it on, as the
 * Settings switch does, makes this conversation's bot the one a point asks, and shows the gesture once; choosing it
 * while it is on turns it off. Null where it cannot run.
 */
/** The keys held to point, as macOS writes them. */
export const SHOW_AND_TELL_KEYS = "⌃⌥";

export function useShowAndTell(botId: string | undefined): { select: () => void; hint: boolean; on: boolean } | null {
  const bridge = typeof window === "undefined" ? undefined : window.ogb?.pointAndAsk;
  const [available, setAvailable] = useState(false);
  const [on, setOn] = useState(false);
  const [hint, setHint] = useState(false);
  useEffect(() => {
    if (!bridge || !botId) return;
    let live = true;
    bridge.state().then((state) => { if (live) { setAvailable(state.available); setOn(state.enabled); } }, () => {});
    return () => { live = false; };
  }, [bridge, botId]);
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);
  const select = useCallback(() => {
    if (!bridge || !botId) return;
    void bridge.state()
      .then((state) => {
        if (!state.available) return state;
        if (state.enabled) return bridge.set(false);
        rememberPointBot(botId);
        return bridge.set(true);
      })
      .then((state) => {
        setAvailable(state.available);
        setOn(state.enabled);
        setHint(state.available && state.enabled);
      }, () => {});
  }, [bridge, botId]);
  return bridge && botId && available ? { select, hint, on } : null;
}

/** The gesture, said once just above the + after Show and tell is chosen. */
export function ShowAndTellHint() {
  return (
    <span data-show-and-tell-hint role="status"
      className="pointer-events-none absolute bottom-full start-0 mb-2 whitespace-nowrap rounded-full bg-ink px-2.5 py-1 text-[12px] font-medium text-app shadow-sm animate-[msg-in_160ms_ease-out] motion-reduce:animate-none">
      {t("composer.showAndTell.hint")}
    </span>
  );
}
