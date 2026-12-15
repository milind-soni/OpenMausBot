import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { AlertTriangle, OctagonAlert } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { HoldDeleteButton } from "./HoldDeleteButton";
import { Layer } from "./Layer";

export type ConfirmTone = "danger" | "neutral";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  /** The way out, "Cancel" unless given. */
  cancelLabel?: string;
  tone?: ConfirmTone;
  icon?: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
  /** A gentler way to the same end, offered beside the confirm button ("Archive instead"). */
  alternative?: { label: string; onClick: () => void };
  pending?: boolean;
  /** The confirm button waits for a choice the body asks for. */
  confirmDisabled?: boolean;
  holdToConfirm?: { from: number; title: string; body: string; target: string };
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Where it sits among open dialogs, when another one above the usual layer asked it. */
  layer?: string;
}

/**
 * Cancel is focused by default so a stray Enter never confirms. A modal Layer: on <body>, where the sidebar's translate
 * below md can't become the containing block, and above the modal that opened it, which then leaves Escape to it.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { open, onCancel, returnFocusRef } = props;
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const cancelAction = useRef(onCancel);
  cancelAction.current = onCancel;
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancelAction.current();
        return;
      }
      if (event.key === "Tab") {
        const controls = dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), select:not([disabled]), textarea:not([disabled])");
        if (!controls?.length) { event.preventDefault(); dialogRef.current?.focus(); return; }
        const first = controls[0]!;
        const last = controls[controls.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const target = opener?.isConnected && opener !== document.body ? opener : returnFocusRef?.current;
      target?.focus();
    };
  }, [open, returnFocusRef]);

  // Capture the opener above before moving focus on open or pending changes.
  useEffect(() => {
    if (!open) return;
    if (props.pending) dialogRef.current?.focus();
    else cancelRef.current?.focus();
  }, [open, props.pending]);

  if (!open) return null;

  return (
    <Layer modal>
      <div
        className={`fixed inset-0 ${props.layer ?? "z-50"} flex items-center justify-center ${props.holdToConfirm ? "ui-scrim p-4 motion-reduce:animate-none" : "bg-black/55 p-6"}`}
        onMouseDown={(event) => event.target === event.currentTarget && onCancel()}
      >
        <ConfirmDialogCard ref={dialogRef} cancelRef={cancelRef} {...props} />
      </div>
    </Layer>
  );
}

export function ConfirmDialogCard({
  ref,
  cancelRef,
  title,
  body,
  confirmLabel,
  cancelLabel = t("common.cancel"),
  tone = "danger",
  icon,
  onCancel,
  onConfirm,
  alternative,
  pending = false,
  confirmDisabled = false,
  holdToConfirm,
}: ConfirmDialogProps & {
  ref?: React.Ref<HTMLDivElement>;
  cancelRef?: React.Ref<HTMLButtonElement>;
}) {
  const danger = tone === "danger";
  const [, refresh] = useState(0);
  const from = holdToConfirm?.from;
  const guard = holdToConfirm && Date.now() >= holdToConfirm.from ? holdToConfirm : undefined;
  useEffect(() => {
    if (from === undefined || guard) return;
    const timer = window.setTimeout(() => refresh((value) => value + 1), Math.max(0, from - Date.now()));
    return () => window.clearTimeout(timer);
  }, [from, guard]);
  return (
    <div
      ref={ref}
      role="alertdialog" data-look="dialog"
      tabIndex={-1}
      aria-modal="true"
      aria-busy={pending}
      aria-labelledby={guard ? "confirm-dialog-banner confirm-dialog-title" : "confirm-dialog-title"}
      aria-describedby={guard ? "confirm-dialog-body confirm-dialog-warning" : "confirm-dialog-body"}
      className={cn(
        "w-full max-w-[420px]", guard ? "bot-delete-warning overflow-x-hidden" : "p-5",
        holdToConfirm ? "ui-modal max-h-full overflow-y-auto" :
          cn("rounded-2xl border bg-panel shadow-2xl", danger ? "border-danger/30" : "border-hairline/50"),
      )}
    >
      {guard && (
        <div id="confirm-dialog-banner" className="flex items-center gap-2 bg-[var(--delete-warning-fill)] px-5 py-2 text-[13px] font-semibold text-white">
          <OctagonAlert aria-hidden="true" size={17} className="shrink-0" />
          {t("sidebar.confirm.permanentDeletion")}
        </div>
      )}
      <div className={guard ? "px-5 py-4" : "flex items-start gap-3"}>
        {!guard && <span aria-hidden="true" className={cn("mt-0.5 shrink-0", danger ? "text-danger" : "text-warning")}>
          {icon ?? <AlertTriangle size={18} />}
        </span>}
        <div className="min-w-0">
          <h2 id="confirm-dialog-title" className={cn("break-words font-semibold text-ink", holdToConfirm ? "text-xl leading-6 tracking-[-0.01em] [overflow-wrap:anywhere]" : "text-[15px]")}>
            {guard?.title ?? title}
          </h2>
          <p id="confirm-dialog-body" className={cn("text-[13px] text-ink-secondary", holdToConfirm ? "mt-2 leading-[18px] [overflow-wrap:anywhere]" : "mt-1.5 leading-relaxed")}>
            {guard?.body ?? body}
          </p>
          {guard && <p id="confirm-dialog-warning" className="mt-4 rounded-e-md border-s-[3px] border-danger bg-danger/10 px-3 py-2 text-[13px] leading-[18px] text-ink">
            <strong className="block font-semibold">{t("sidebar.confirm.cannotUndo")}</strong>
            {t("sidebar.confirm.wholeBotWarning")}
          </p>}
        </div>
      </div>
      <div className={cn("flex flex-wrap justify-end gap-2", guard ? "border-t border-hairline px-5 py-3" : "mt-5")}>
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          disabled={pending}
          className={holdToConfirm ? "ui-button ui-button-lg ui-button-pill ui-button-ghost touch:min-h-11" : "rounded-full px-4 py-2 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink"}
        >
          {cancelLabel}
        </button>
        {alternative && <button type="button" data-confirm-alternative onClick={alternative.onClick} disabled={pending}
          className={holdToConfirm ? "ui-button ui-button-lg ui-button-pill touch:min-h-11" : "rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white hover:brightness-110"}>{alternative.label}</button>}
        {guard ? <HoldDeleteButton key={guard.target} disabled={pending || confirmDisabled} onConfirm={onConfirm} /> : <button
          type="button"
          onClick={() => {
            if (from !== undefined && Date.now() >= from) refresh((value) => value + 1);
            else onConfirm();
          }}
          disabled={pending || confirmDisabled}
          className={holdToConfirm ? "ui-button ui-button-lg ui-button-pill border-danger text-ink touch:min-h-11" : cn(
            "rounded-full px-4 py-2 text-[13px] font-medium",
            danger ? "bg-danger text-white hover:brightness-110" : "bg-accent text-white hover:brightness-110",
          )}
        >
          {confirmLabel}
        </button>}
      </div>
    </div>
  );
}
