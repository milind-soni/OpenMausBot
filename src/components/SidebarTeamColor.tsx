import { useState } from "react";
import { Palette } from "lucide-react";

import { cn } from "@/lib/cn";
import { saveDepartmentColor } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import { MAUS_COLOR_LABEL, MAUS_COLOR_NAMES, MAUS_COLORS, type MausColor } from "@/lib/mascot";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { MENU_ITEM } from "./menu-recipe";

// Chrome is the palette's one gradient; a department's mark is a solid colour.
const CHOICES: readonly (MausColor | null)[] = [null, ...MAUS_COLOR_NAMES.filter((color) => color !== "chrome")];

/** The solid dot a coloured department wears before its name. */
export function DepartmentColorDot({ color }: { color: MausColor }) {
  return <span aria-hidden="true" data-section-color={color} className="size-2 shrink-0 rounded-full" style={{ background: MAUS_COLORS[color] }} />;
}

/** A coloured department's card in Simple mode: the colour, light and solid, in place of the plain card ground. */
export function departmentCardTint(color: MausColor | undefined) {
  return color ? { background: `color-mix(in srgb, ${MAUS_COLORS[color]} 2.5%, transparent)` } : undefined;
}

/** That tint with the indent a nested department's depth gives it; neither, no style at all. */
export function departmentCardStyle(tint: { background: string } | undefined, depth: number | undefined) {
  return tint || depth !== undefined ? { ...tint, ...(depth !== undefined ? { marginInlineStart: depth * 8 } : {}) } : undefined;
}

/** The Color entry of a department's menu: no colour, then the bot palette. */
export function DepartmentColorMenu({ name, onDone }: { name: string; onDone: () => void }) {
  const current = useStoreSelector((state) => state.departmentMeta?.colors?.[name] ?? null);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const pick = async (color: MausColor | null) => {
    if (color === current) return onDone();
    setSaving(true);
    try {
      dispatch({ type: "departmentMeta", departmentMeta: (await saveDepartmentColor(name, color)).departmentMeta });
      onDone();
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div role="group" aria-label={t("team.color")} data-team-color="">
      <div className={cn(MENU_ITEM, "[&>svg]:shrink-0 [&>svg]:text-ink-secondary")}><Palette size={16} aria-hidden="true" /><span className="min-w-0 truncate">{t("team.color")}</span></div>
      <div className="flex flex-wrap gap-1.5 px-2 pb-1.5 ps-8">
        {CHOICES.map((color) => {
          const label = t(color ? MAUS_COLOR_LABEL[color] : "team.colorNone");
          return (
            <button key={color ?? "none"} type="button" role="menuitemradio" aria-checked={color === current} aria-label={label} title={label}
              data-team-color-choice={color ?? "none"} disabled={saving} onClick={() => void pick(color)}
              className={cn("grid size-5 place-items-center rounded-full border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-60",
                color ? "border-ink/10" : "border-ink/55 text-ink/55", color === current && "ring-2 ring-ink/70 ring-offset-2 ring-offset-menu")}
              style={color ? { background: MAUS_COLORS[color] } : undefined}>
              {!color && <span aria-hidden="true" className="h-[1.5px] w-[60%] -rotate-45 rounded-full bg-current" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
