import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, EyeOff } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { MENU_GUTTER, MENU_ICON, MENU_ROW, MENU_TRAILING } from "./menu-recipe";

/** A picker's hidden models, folded under a row that counts them; each row brings one back. */
export function HiddenModelRows<T>({ options, render }: { options: readonly T[]; render: (option: T) => ReactNode }) {
  const [shown, setShown] = useState(false);
  if (options.length === 0) return null;
  return (
    <div data-model-hidden className="mt-1 flex flex-col gap-0.5">
      <button type="button" data-menu-row data-hidden-toggle aria-expanded={shown}
        onClick={() => setShown((open) => !open)} className={cn(MENU_ROW, "text-ink-secondary hover:text-ink")}>
        <span className={MENU_GUTTER}><EyeOff size={16} className={MENU_ICON} aria-hidden="true" /></span>
        <span className="min-w-0 flex-1 truncate">{t("model.hidden", { count: options.length })}</span>
        {shown ? <ChevronUp size={16} className={MENU_TRAILING} aria-hidden="true" /> : <ChevronDown size={16} className={MENU_TRAILING} aria-hidden="true" />}
      </button>
      {shown && options.map(render)}
    </div>
  );
}
