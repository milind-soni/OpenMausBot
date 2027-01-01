import { useEffect, useRef, type FormEvent, type MouseEvent, type RefObject } from "react";

import { openBackLayer } from "@/lib/phone-back";
import { imeComposing } from "@/lib/send-key";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]';

/** Whether the key event belongs to an open menu: then Escape closes the menu, not the dialog around it. */
export function opensPopupNow(target: EventTarget | null): boolean {
  const closest = (target as Partial<Element> | null)?.closest;
  return typeof closest === "function" && Boolean(closest.call(target, '[aria-haspopup][aria-expanded="true"], [role="combobox"][aria-expanded="true"], [data-select-menu]'));
}

function insideNestedDialog(target: EventTarget | null, dialog: HTMLElement): boolean {
  const closest = (target as Partial<Element> | null)?.closest;
  if (typeof closest !== "function") return false;
  const owner = closest.call(target, '[role="dialog"], [role="alertdialog"], dialog[open]');
  return owner !== null && owner !== dialog;
}

/** The dialog element needs `tabIndex={-1}` so it can take focus when it has no field to start in. */
export function useModalDialog(dialogRef: RefObject<HTMLElement | null>, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.contains(document.activeElement)) dialog.focus();
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE))
      .filter((element) => element.getAttribute("tabindex") !== "-1" && !element.closest("[hidden], [inert]"));
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || imeComposing(event)) return;
      if (event.key === "Escape") {
        if (opensPopupNow(event.target) || insideNestedDialog(event.target, dialog)) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = focusable();
      if (!controls.length) return event.preventDefault();
      const first = controls[0]!;
      const last = controls[controls.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement) || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", onKey);
    const leave = openBackLayer({ steps: 1, back: () => onCloseRef.current() });
    return () => {
      leave();
      dialog.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
  }, [dialogRef]);
}

/** For the scrim around a dialog with a Save or Create button: a press beside the dialog closes it until the person has
 * written in a multi-line field. Escape and the dialog's own buttons always close it. */
export function useScrimClose(onClose: () => void) {
  const written = useRef(false);
  return {
    onInput: (event: FormEvent) => { if (event.target instanceof HTMLTextAreaElement) written.current = true; },
    onMouseDown: (event: MouseEvent) => {
      if (event.target !== event.currentTarget) return;
      // The browser moves focus out of the dialog on a press, and Escape is heard only inside it.
      if (written.current) event.preventDefault();
      else onClose();
    },
  };
}
