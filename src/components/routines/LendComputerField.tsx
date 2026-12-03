import { Laptop } from "lucide-react";

import { t } from "@/lib/i18n";

/** The per-routine opt-in for the computer the person lends this server; off until they save it on. */
export function LendComputerField({ checked, onChange }: { checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex items-start gap-3 rounded-xl border border-hairline/40 bg-inset/40 px-3.5 py-3">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="mt-0.5 accent-accent" />
      <span>
        <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink"><Laptop size={14} aria-hidden="true" />{t("routines.editor.lentComputerLabel")}</span>
        <span className="mt-1 block text-[11px] leading-relaxed text-ink-secondary">{t("routines.editor.lentComputerHelp")}</span>
      </span>
    </label>
  );
}
