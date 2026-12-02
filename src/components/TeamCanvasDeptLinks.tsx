import { t } from "@/lib/i18n";
import type { DepartmentLinkLine } from "@/lib/team-canvas-dept-links";

/** Visual connectors drawn between linked departments on the Team Map. */
export function TeamCanvasDeptLinks({ lines }: { lines: readonly DepartmentLinkLine[] }) {
  if (lines.length === 0) return null;
  return (
    <div aria-hidden data-dept-links className="pointer-events-none absolute left-0 top-0">
      <svg className="absolute left-0 top-0 overflow-visible" width={1} height={1}>
        {lines.map((line) => (
          <g key={line.key} data-dept-link={`${line.from}:${line.to}`} data-dept-link-mode={line.mode}>
            <title>
              {t(line.mode === "chiefs" ? "team.coordination.linkChiefs" : "team.coordination.linkAll", {
                from: line.from,
                to: line.to,
              })}
            </title>
            <path
              d={line.path}
              fill="none"
              strokeLinecap="round"
              strokeWidth={1.75}
              strokeDasharray="6 5"
              className="stroke-accent/45"
            />
            <circle cx={line.start.x} cy={line.start.y} r={3.5} className="fill-accent/65" />
            <circle cx={line.end.x} cy={line.end.y} r={3.5} className="fill-accent/65" />
          </g>
        ))}
      </svg>
      {lines.map((line) => (
        <span
          key={`${line.key}:badge`}
          data-dept-link-badge={`${line.from}:${line.to}`}
          style={{ left: line.label.x, top: line.label.y }}
          className="absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border border-accent/25 bg-panel/95 px-2 py-0.5 text-[10px] font-medium text-accent shadow-xs"
        >
          {t(line.mode === "chiefs" ? "team.coordination.badgeChiefs" : "team.coordination.badgeAll")}
        </span>
      ))}
    </div>
  );
}
