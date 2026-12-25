import { useId, useRef, type FormEvent, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useKeepFocus } from "@/hooks/use-keep-focus";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { Layer } from "../Layer";

export interface SheetAction {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}

/** The one dialog a team's screens open: a centred title, the question, and at most one action. Without an action it is
 * a sheet of choices that save as they are made, and Done closes it. */
export function Sheet({ title, onClose, action, children, className, data }: {
  title: string;
  onClose: () => void;
  action?: SheetAction;
  children: ReactNode;
  className?: string;
  data?: Record<`data-${string}`, string>;
}) {
  const dialog = useRef<HTMLFormElement>(null);
  const titleId = useId();
  useModalDialog(dialog, onClose);
  useKeepFocus(dialog);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!action) onClose();
    else if (!action.disabled) action.onPress();
  };
  return (
    <Layer modal>
      <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
        onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
        <form ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} data-look="dialog" data-sheet="" {...data}
          onSubmit={submit} className={cn("ui-modal flex max-h-full w-full max-w-[440px] flex-col text-ink outline-none", className)}>
          <h2 id={titleId} title={title} className="shrink-0 truncate px-[30px] pt-[18px] text-center text-[17px] font-medium leading-5">{title}</h2>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[30px] pb-[25px] pt-6 max-md:px-5">{children}</div>
          <div className="ui-modal-divider shrink-0" />
          <div className="flex h-14 shrink-0 items-center justify-between pe-3 ps-[30px] max-md:ps-5">
            {action ? <>
              <button type="button" onClick={onClose} className="-ms-3 h-8 rounded-full px-3 text-[15px] leading-5 text-ink-secondary hover:text-ink touch:h-10">{t("common.cancel")}</button>
              <button type="submit" disabled={action.disabled} className="ui-button ui-button-primary h-8 min-w-[68px] rounded-full px-4 text-[15px] font-normal touch:h-10">{action.label}</button>
            </> : <button type="submit" className="ui-button ui-button-primary ms-auto h-8 min-w-[68px] rounded-full px-4 text-[15px] font-normal touch:h-10">{t("common.done")}</button>}
          </div>
        </form>
      </div>
    </Layer>
  );
}
