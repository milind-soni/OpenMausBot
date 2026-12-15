import { useEffect, useState } from "react";
import { CLOUD_OFFER_POPUP } from "./CloudOfferPopup";
import { GROK_MOVE_POPUP } from "./GrokMovePopup";
import { NEW_LOOK_NOTICE } from "./NewLookNotice";
import { SIMPLE_MODE_PROMPT } from "./SimpleModePrompt";
import { UPDATES_CONSENT_POPUP } from "./UpdatesConsent";
import { TEAM_NEWS_POPUP } from "./whats-new/TeamNewsPopup";
import { TEAMS_POPUP } from "./whats-new/TeamsPopup";
import { WHATS_NEW_POPUP } from "./whats-new/WhatsNewPopup";

export { useDesktopNotices } from "./desktop-notices";

const OTHER_DIALOGS = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-tour-card], [data-cloud-setup-ready]';
const QUEUE_POPUPS = [TEAMS_POPUP, TEAM_NEWS_POPUP, GROK_MOVE_POPUP, CLOUD_OFFER_POPUP, WHATS_NEW_POPUP, UPDATES_CONSENT_POPUP, SIMPLE_MODE_PROMPT, NEW_LOOK_NOTICE].join(", ");
/** A first run's own screens on a Cloud: its welcome, its first ask and a team's welcome to a new member. */
const FIRST_SCREENS = "[data-cloud-welcome], [data-cloud-intent], [data-team-welcome]";
const OBSERVED_ATTRIBUTES = [
  "role", "aria-modal", "hidden", "style", "class", "open",
  "data-tour-card", "data-cloud-setup-ready", "data-cloud-welcome", "data-cloud-intent", "data-team-welcome",
];

/** A card on screen that asks the person something: an approval, a question. */
const ASK_CARDS = "[data-ask-card]";

/** Any dialog on screen counts, modal or not, and the card that says a new Cloud is set up; never the queue's own popups.
 * `firstScreens`: a first run's own screens count too; `asks`: so does a card asking the person something. */
export function otherDialogOpen(firstScreens = false, asks = false): boolean {
  const selector = [OTHER_DIALOGS, ...(firstScreens ? [FIRST_SCREENS] : []), ...(asks ? [ASK_CARDS] : [])].join(", ");
  return [...document.querySelectorAll<HTMLElement>(selector)].some(element => !element.closest(QUEUE_POPUPS) && element.checkVisibility());
}

const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;
let scheduled = false;

function notifyDialogListeners(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const listener of listeners) listener();
  });
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible") notifyDialogListeners();
}

function subscribeDialogChanges(listener: () => void): () => void {
  listeners.add(listener);
  if (!observer && typeof MutationObserver !== "undefined" && document.body) {
    observer = new MutationObserver(notifyDialogListeners);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && observer) {
      observer.disconnect();
      observer = null;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  };
}

export function useOtherDialogOpen(watch: boolean, firstScreens = false, asks = false): boolean {
  const [open, setOpen] = useState(() => (watch ? otherDialogOpen(firstScreens, asks) : false));
  const [tracked, setTracked] = useState({ watch, firstScreens, asks });
  if (tracked.watch !== watch || tracked.firstScreens !== firstScreens || tracked.asks !== asks) {
    setTracked({ watch, firstScreens, asks });
    setOpen(watch ? otherDialogOpen(firstScreens, asks) : false);
  }
  useEffect(() => {
    if (!watch) return;
    const sync = () => setOpen((current) => {
      const next = otherDialogOpen(firstScreens, asks);
      return current === next ? current : next;
    });
    sync();
    return subscribeDialogChanges(sync);
  }, [watch, firstScreens, asks]);
  return watch && open;
}
