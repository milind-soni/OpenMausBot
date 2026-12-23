import { visibleMessages } from "@/state/snapshot-navigation";
import type { Bot } from "@/state/store";

// Electron 43 uses ⌘⇧R for force reload, so Start fresh uses K instead.
export const START_FRESH_KEYS = {
  mac: ["⌘", "⇧", "K"],
  win: ["Ctrl", "Shift", "K"],
} as const;

const MODAL_OPEN = 'dialog[open], [aria-modal="true"]';
const IN_DIALOG = "dialog, [role=dialog], [role=alertdialog]";

type KeyEvent = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented" | "isComposing"> & {
  target?: EventTarget | null;
};

export function isStartFreshShortcut(event: KeyEvent): boolean {
  if (
    event.defaultPrevented || event.isComposing
    || !(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey
    || event.key.toLowerCase() !== "k"
  ) {
    return false;
  }
  const target = event.target;
  if (typeof Element !== "undefined" && target instanceof Element && target.closest(IN_DIALOG)) return false;
  if (typeof document !== "undefined" && document.querySelector(MODAL_OPEN)) return false;
  return true;
}

export type StartFreshRefusal = "busy" | "empty" | "fresh";

export function startFreshRefusal(bot: Pick<Bot, "busy" | "messages" | "activeLeafId">): StartFreshRefusal | null {
  if (bot.busy) return "busy";
  const messages = visibleMessages(bot);
  if (messages.length === 0) return "empty";
  return messages.at(-1)?.compaction?.fresh === true ? "fresh" : null;
}
