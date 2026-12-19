import { Eye, EyeOff } from "lucide-react";
import { hiddenModelKey, toggleHiddenModel, useHiddenModels } from "@/lib/hidden-models";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

/** Hides a model from the pickers on this device, or brings it back when it is already hidden. */
export function HideModelButton({ instanceId, model, name, current = false }: { instanceId: string; model: string; name: string; current?: boolean }) {
  const hidden = useHiddenModels().has(hiddenModelKey(instanceId, model));
  if (current && !hidden) return null;
  const label = t(hidden ? "model.unhide" : "model.hide", { name });
  return (
    <button
      type="button"
      data-model-hide
      tabIndex={-1}
      data-hidden-key={hiddenModelKey(instanceId, model)}
      aria-pressed={hidden}
      aria-label={label}
      title={label}
      onClick={(event) => {
        const button = event.currentTarget;
        const ownedFocus = document.activeElement === button;
        const menu = button.closest<HTMLElement>("[data-model-picker-content], [data-backup-menu]");
        const row = button.parentElement?.querySelector<HTMLElement>("[data-menu-row]");
        const index = row && menu ? [...menu.querySelectorAll<HTMLElement>("[data-menu-row]")].indexOf(row) : -1;
        toggleHiddenModel(instanceId, model);
        if (!ownedFocus) return;
        queueMicrotask(() => {
          const root = menu?.isConnected ? menu : document.querySelector<HTMLElement>("[data-model-picker-content], [data-backup-menu]");
          if (!root) return;
          const rows = [...root.querySelectorAll<HTMLElement>("[data-menu-row]")];
          const next = (index >= 0 ? rows[Math.min(index, rows.length - 1)] : undefined)
            ?? rows.find((one) => !one.hasAttribute("disabled"))
            ?? root.querySelector<HTMLElement>("[data-menu-search]")
            ?? root;
          next.focus({ preventScroll: true });
        });
      }}
      className={cn("absolute end-8 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-tertiary hover:text-ink",
        hidden ? "opacity-100" : "opacity-0 group-hover/model:opacity-100 touch:opacity-100 focus-visible:opacity-100 peer-focus-visible/row:opacity-100")}
    >
      {hidden ? <Eye size={13} aria-hidden="true" /> : <EyeOff size={13} aria-hidden="true" />}
    </button>
  );
}
