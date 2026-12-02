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

export function focusComposerFromShortcut(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.repeat || imeComposing(event) || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key.toLowerCase() !== "i" || readFocusComposerKey() !== (event.shiftKey ? "shift-i" : "i")) return;

  const origin = event.composedPath()[0];
  const target = origin instanceof Element ? origin : document.activeElement;
  const editable = target?.closest("[contenteditable]");
  if (target?.closest(EDITABLE) || (editable && editable.getAttribute("contenteditable") !== "false")) return;
  if (target?.closest(OVERLAY) || Array.from(document.querySelectorAll<HTMLElement>(OVERLAY)).some(isVisible)) return;

  const panel = target?.closest(THREAD_PANEL);
  const composers = panel
    ? panel.querySelectorAll<HTMLTextAreaElement>(COMPOSER)
    : document.querySelectorAll<HTMLTextAreaElement>(`[data-look="app"] ${CHAT} ${COMPOSER}`);
  const composer = Array.from(composers).find((field) => (field.closest(THREAD_PANEL) === (panel ?? null)) && isVisible(field));
  if (!composer) return;
  composer.focus();
  if (document.activeElement === composer) event.preventDefault();
}
