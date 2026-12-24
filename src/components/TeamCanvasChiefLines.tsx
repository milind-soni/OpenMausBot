import { Crown, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { CHIEF_LABEL, type ChiefLead, type ChiefLine } from "@/lib/team-canvas-chiefs";

/** Who is in charge of whom on the Team map: a solid line from each Chief of Staff to every other department it leads. */
export function TeamCanvasChiefLines({ lines }: { lines: readonly ChiefLine[] }) {
  if (lines.length === 0) return null;
  return <svg aria-hidden data-chief-lines className="pointer-events-none absolute left-0 top-0 overflow-visible" width={1} height={1}>
    {lines.map((line) => <g key={line.key} data-chief-line={line.key}>
      <path d={line.path} fill="none" strokeLinejoin="round" strokeLinecap="round" strokeWidth={2} className="stroke-ink-secondary/70" />
      <path d={line.arrow} className="fill-ink-secondary" />
    </g>)}
  </svg>;
}

/** The Chief's name on its line, with the way to take it off that department. */
export function TeamCanvasChiefLabels({ lines, departmentName, onRemove }: {
  lines: readonly ChiefLine[];
  departmentName: (key: string) => string;
  onRemove?: (lead: ChiefLead) => void;
}) {
  if (lines.length === 0) return null;
  return <ul aria-label={t("canvas.lead.list")} className="pointer-events-none absolute left-0 top-0">
    {lines.map((line) => <li key={line.key} data-chief-label={line.key} title={t("canvas.lead.line", { name: line.name, team: departmentName(line.to) })}
      style={{ left: line.label.x, top: line.label.y, maxWidth: CHIEF_LABEL.width }}
      className="pointer-events-auto absolute flex h-[22px] -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border border-hairline/60 bg-panel px-2 text-[11px] font-medium text-ink-secondary shadow-xs">
      <Crown size={11} aria-hidden="true" className="shrink-0 text-warning" />
      <span className="truncate" aria-hidden="true">{line.name}</span>
      <span className="sr-only">{t("canvas.lead.line", { name: line.name, team: departmentName(line.to) })}</span>
      {onRemove && <button type="button" onClick={() => onRemove(line)} aria-label={t("canvas.lead.remove", { name: line.name, team: departmentName(line.to) })} title={t("canvas.lead.remove", { name: line.name, team: departmentName(line.to) })}
        className="-me-1 flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:size-6"><X size={11} aria-hidden="true" /></button>}
    </li>)}
  </ul>;
}
