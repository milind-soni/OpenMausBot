import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "@/lib/i18n";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { Layer } from "../Layer";

export function DialogTitle({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="-my-[5px] -me-2 flex items-center justify-between gap-2" data-dialog-title="">
      <div className="min-w-0 text-[17px] font-semibold leading-[22px] tracking-[-0.01em] text-ink">{title}</div>
      <button type="button" onClick={onClose} aria-label={t("common.close")}
        className="ui-icon-button size-8 shrink-0 cursor-pointer rounded-full text-ink-secondary hover:bg-menu-hover hover:text-ink">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

const focusLost = () => document.activeElement === null || document.activeElement === document.body;

/** `busy`: a change runs and the fields are switched off, which drops the focus and Escape with it; it comes back to the
 * first field after. `returnTo`: what gets the focus once the dialog is closed and the button that opened it is gone. */
export function SettingsDialog({ title, onClose, children, footer, label, busy = false, returnTo }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; label?: string; busy?: boolean; returnTo?: string }) {
  const root = useRef<HTMLDivElement>(null);
  useModalDialog(root, onClose);
  const start = () => {
    root.current?.querySelector<HTMLElement>("input:not([disabled], [type=hidden]), textarea:not([disabled]), select:not([disabled]), button[data-autofocus]:not([disabled])")?.focus();
  };
  useEffect(start, []);
  useEffect(() => { if (!busy && focusLost()) start(); }, [busy]);
  useEffect(() => () => {
    if (returnTo && focusLost()) document.querySelector<HTMLElement>(returnTo)?.focus();
  }, [returnTo]);
  // The second press of a double click on the button that opened this lands beside the dialog: it is not a press to close it.
  return (
    <Layer modal>
      <div ref={root} role="dialog" tabIndex={-1} aria-modal="true" aria-label={label ?? title} data-settings-look="simple" data-settings-dialog=""
        className="ui-scrim ui-scrim-light fixed inset-0 z-50 flex items-center justify-center p-4" onMouseDown={(event) => event.target === event.currentTarget && event.detail < 2 && onClose()}>
        <div className="relative flex max-h-full w-full max-w-[440px] flex-col gap-4 overflow-y-auto break-words rounded-2xl border-[0.5px] border-(--settings-edge) bg-app p-4 text-ink shadow-xl sm:p-6">
          <DialogTitle title={title} onClose={onClose} />
          {children}
          {footer && <div className="flex flex-wrap items-center justify-end gap-2">{footer}</div>}
        </div>
      </div>
    </Layer>
  );
}
