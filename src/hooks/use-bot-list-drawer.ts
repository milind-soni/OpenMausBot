import { useCallback, useEffect, useRef, useState, type RefObject, type SyntheticEvent } from "react";

export interface DrawerPlace {
  selectedId: string;
  botThread: string | undefined;
  groupThread: string | undefined;
  view: string;
  pluginsOpen: boolean;
  settingsOpen: boolean;
}

const KEEPS_LIST_OPEN = "[data-team-side]";

interface DrawerState {
  open: boolean;
  /** What is on screen was reached from the list, so going back shows the list again. */
  fromList: boolean;
  /** The list came back with the back button: it is the first screen, and back from it leaves the app. */
  first: boolean;
}

const CLOSED: DrawerState = { open: false, fromList: false, first: false };

/** Close the on-screen keyboard without taking focus off the menu button a keyboard user just activated. */
function blurEditableField() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return;
  if (active.isContentEditable || active.matches("input, textarea, select")) active.blur();
}

/**
 * The bot list that covers a narrow window. It closes when the person goes somewhere: another chat or page, or a
 * conversation they picked while it was open. A conversation that changes under it by itself (the one the app settles on
 * as it starts, a switch made on another device) leaves it open.
 */
export function useBotListDrawer(place: DrawerPlace) {
  const [state, setState] = useState<DrawerState>(CLOSED);
  const acted = useRef(false);
  const show = useCallback(() => {
    acted.current = false;
    blurEditableField();
    setState((s) => ({ ...s, open: true, first: false }));
  }, []);
  const hide = useCallback(() => setState((s) => ({ ...s, open: false, first: false })), []);
  const noteAction = useCallback((event: SyntheticEvent) => {
    if (!(event.target instanceof Element && event.target.closest(KEEPS_LIST_OPEN))) acted.current = true;
  }, []);
  /** Closes the list for something picked in it, which going back leaves for the list again. */
  const leave = useCallback(() => setState((s) => (s.open ? { open: false, fromList: true, first: false } : s)), []);
  useEffect(() => {
    leave();
  }, [place.selectedId, place.view, leave]);
  // Opening the apps page or a bot's settings goes somewhere; closing one (as back does from it) does not.
  useEffect(() => {
    if (place.pluginsOpen) leave();
  }, [place.pluginsOpen, leave]);
  useEffect(() => {
    if (place.settingsOpen) leave();
  }, [place.settingsOpen, leave]);
  useEffect(() => {
    if (acted.current) leave();
  }, [place.botThread, place.groupThread, leave]);
  /** One step back: the open list closes, and a screen reached from the list brings the list back. */
  const back = useCallback(() => {
    acted.current = false;
    setState((s) => {
      if (s.open) return { ...s, open: false, first: false };
      if (!s.fromList) return s;
      blurEditableField();
      return { open: true, fromList: false, first: true };
    });
  }, []);
  const backSteps = (state.open && !state.first ? 1 : 0) + (state.fromList ? 1 : 0);
  return { open: state.open, show, hide, leave, noteAction, back, backSteps };
}

/** Focus the closed list would leave nowhere goes to the button that opens it, unless what came on screen took it. */
export function useFocusPastList(covering: boolean, menuButton: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!covering) return;
    return () => {
      const active = document.activeElement;
      if (!active || active === document.body || active.closest("[data-team-sidebar]")) menuButton.current?.focus();
    };
  }, [covering, menuButton]);
}
