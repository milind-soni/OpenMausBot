import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";

import { t } from "@/lib/i18n";

const HOLD_MS = 2000;

function insideButton(event: PointerEvent<HTMLButtonElement>) {
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  return event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
}

export function HoldDeleteButton({ disabled, onConfirm }: { disabled: boolean; onConfirm: () => void }) {
  const press = useRef<{ input: number | string; start: number; timer: number } | null>(null);
  const [phase, setPhase] = useState<"idle" | "holding" | "ready">("idle");
  const cancel = useCallback(() => {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    press.current = null;
    setPhase("idle");
  }, []);

  useEffect(() => {
    if (disabled) cancel();
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      cancel();
    };
  }, [disabled, cancel]);

  function begin(input: number | string) {
    if (disabled || press.current) return;
    press.current = { input, start: performance.now(), timer: window.setTimeout(() => setPhase("ready"), HOLD_MS) };
    setPhase("holding");
  }

  function release(input: number | string) {
    const active = press.current;
    if (active?.input !== input) return;
    cancel();
    if (!disabled && performance.now() - active.start >= HOLD_MS) onConfirm();
  }

  return <button
    type="button" disabled={disabled}
    className="ui-button ui-button-lg ui-button-pill relative touch-none select-none overflow-hidden border-danger bg-[var(--delete-warning-fill)] text-white hover:bg-[var(--delete-warning-fill)] active:bg-[var(--delete-warning-fill)] touch:min-h-11"
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      begin(event.pointerId);
    }}
    onPointerMove={(event) => {
      if (press.current?.input === event.pointerId && !insideButton(event)) cancel();
    }}
    onPointerUp={(event) => {
      if (event.button !== 0 || press.current?.input !== event.pointerId) return;
      if (insideButton(event)) release(event.pointerId);
      else cancel();
    }}
    onPointerLeave={cancel} onPointerCancel={cancel} onLostPointerCapture={cancel}
    onBlur={cancel} onContextMenu={(event) => event.preventDefault()}
    onKeyDown={(event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (!event.repeat) begin(event.key);
    }}
    onKeyUp={(event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      release(event.key);
    }}
  >
    <span aria-hidden="true" data-phase={phase}
      className="delete-hold-progress pointer-events-none absolute inset-x-0 bottom-0 h-1 origin-left bg-current rtl:origin-right"
      style={{ transitionDuration: phase === "idle" ? "0ms" : `${HOLD_MS}ms` }} />
    <span className="grid" aria-live="polite">
      <span className="col-start-1 row-start-1" style={{ visibility: phase === "ready" ? "hidden" : "visible" }}>{t("sidebar.confirm.holdDelete", { seconds: HOLD_MS / 1000 })}</span>
      <span className="col-start-1 row-start-1" style={{ visibility: phase === "ready" ? "visible" : "hidden" }}>{t("sidebar.confirm.releaseDelete")}</span>
    </span>
  </button>;
}
