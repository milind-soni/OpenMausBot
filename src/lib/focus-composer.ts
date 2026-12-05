import { readFocusComposerKey } from "./focus-composer-key";
import { imeComposing } from "./send-key";

const THREAD_PANEL = "[data-thread-panel]";
const CHAT = 'main[data-look="chat"]';
const COMPOSER = '[data-tour="composer"] textarea:not(:disabled):not([readonly])';
const EDITABLE = "input, textarea, select, [role=textbox], [role=searchbox], [role=combobox]";
const OVERLAY = "dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox], [aria-modal=true], [popover]";
const HIDDEN = '[hidden], [inert], [aria-hidden="true"]';

function isVisible(element: HTMLElement): boolean {
  if (element.closest(HIDDEN)) return false;
  if (typeof element.checkVisibility === "function") {
    return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

function shortcutTarget(event: KeyboardEvent): Element | null {
  const origin = event.composedPath()[0];
  return origin instanceof Element ? origin : document.activeElement;
}

/** The configured focus-composer key, pressed outside text input and with no picker or dialog open. */
export function isFocusComposerShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.repeat || imeComposing(event) || event.altKey || event.ctrlKey || event.metaKey) return false;
  if (event.key.toLowerCase() !== "i" || readFocusComposerKey() !== (event.shiftKey ? "shift-i" : "i")) return false;

  const target = shortcutTarget(event);
  const editable = target?.closest("[contenteditable]");
  if (target?.closest(EDITABLE) || (editable && editable.getAttribute("contenteditable") !== "false")) return false;
  return !target?.closest(OVERLAY) && !Array.from(document.querySelectorAll<HTMLElement>(OVERLAY)).some(isVisible);
}

/** Focuses the main chat's composer (not a thread panel's); used after the shortcut brings chat back. */
export function focusChatComposer(): boolean {
  const composer = Array.from(document.querySelectorAll<HTMLTextAreaElement>(`[data-look="app"] ${CHAT} ${COMPOSER}`))
    .find((field) => !field.closest(THREAD_PANEL) && isVisible(field));
  composer?.focus();
  return Boolean(composer) && document.activeElement === composer;
}

export function focusComposerFromShortcut(event: KeyboardEvent): void {
  if (!isFocusComposerShortcut(event)) return;
  const target = shortcutTarget(event);
  const panel = target?.closest(THREAD_PANEL);
  const composers = panel
    ? panel.querySelectorAll<HTMLTextAreaElement>(COMPOSER)
    : document.querySelectorAll<HTMLTextAreaElement>(`[data-look="app"] ${CHAT} ${COMPOSER}`);
  const composer = Array.from(composers).find((field) => (field.closest(THREAD_PANEL) === (panel ?? null)) && isVisible(field));
  if (!composer) return;
  composer.focus();
  if (document.activeElement === composer) event.preventDefault();
}
