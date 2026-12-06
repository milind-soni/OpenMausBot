import { useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

import { t } from "@/lib/i18n";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { headerIconButtonCls } from "./rows";

export function SettingPopup({ title, onClose, children, ...rest }: { title: string; onClose: () => void; children: ReactNode; "data-setting-popup"?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useModalDialog(ref, onClose);
  return createPortal(
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-6" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        ref={ref}
        {...rest}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="ui-modal flex max-h-[min(720px,calc(100vh-48px))] w-full max-w-[520px] animate-pop-in flex-col outline-none motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-center gap-3 px-6 pb-3 pt-5">
          <h2 id={titleId} className="min-w-0 flex-1 truncate text-[20px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
          <button type="button" data-setting-popup-close onClick={onClose} aria-label={t("common.close")} title={t("common.close")} className={`-me-2 ${headerIconButtonCls}`}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-6 pb-6 pt-1">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function PopupSection({ title, children, ...rest }: { title: string; children: ReactNode; "data-popup-section"?: string }) {
  return (
    <section {...rest} className="flex flex-col gap-2 pt-2 first:pt-0 [&_[data-card-spacer]]:hidden">
      <h3 className="px-1 text-[13px] font-medium text-ink-secondary">{title}</h3>
      {children}
    </section>
  );
}
