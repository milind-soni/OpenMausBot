import { useCallback, useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { rememberPointBot } from "@/lib/point-chat";

/** How long the gesture's hint stays beside the + after Show and tell is chosen. */
const HINT_MS = 6_000;

/**
 * Show and tell in the composer's +: on this Mac app's own page, where Point and ask can run (the bridge says so; a
 * remote page, another system or a computer whose bots moved has no such entry). Choosing it turns Point and ask on
 * when it is off, as the Settings switch does, makes this conversation's bot the one a point asks, and shows the
 * gesture once. Null where it cannot run.
 */
export function useShowAndTell(botId: string | undefined): { select: () => void; hint: boolean } | null {
  const bridge = typeof window === "undefined" ? undefined : window.ogb?.pointAndAsk;
  const [available, setAvailable] = useState(false);
  const [hint, setHint] = useState(false);
  useEffect(() => {
    if (!bridge || !botId) return;
    let live = true;
    bridge.state().then((state) => { if (live) setAvailable(state.available); }, () => {});
    return () => { live = false; };
  }, [bridge, botId]);
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);
  const select = useCallback(() => {
    if (!bridge || !botId) return;
    rememberPointBot(botId);
    void bridge.state()
      .then((state) => (state.available && !state.enabled ? bridge.set(true) : state))
      .then((state) => { setAvailable(state.available); if (state.available && state.enabled) setHint(true); }, () => {});
  }, [bridge, botId]);
  return bridge && botId && available ? { select, hint } : null;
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
