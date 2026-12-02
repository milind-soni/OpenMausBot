import { cn } from "@/lib/cn";
import { departmentPairKey } from "@/lib/cross-dept-handoff";
import { t } from "@/lib/i18n";
import type { DepartmentLinkLine } from "@/lib/team-canvas-dept-links";

/** Visual connectors drawn between linked departments on the Team Map. */
export function TeamCanvasDeptLinks({
  lines,
  activePairs,
}: {
  lines: readonly DepartmentLinkLine[];
  activePairs?: ReadonlyMap<string, "running" | "queued">;
}) {
  if (lines.length === 0) return null;
  return (
    <div aria-hidden data-dept-links className="pointer-events-none absolute left-0 top-0">
      <svg className="absolute left-0 top-0 overflow-visible" width={1} height={1}>
        {lines.map((line) => {
          const active = activePairs?.get(departmentPairKey(line.from, line.to));
          const strokeClass = active === "running"
            ? "animate-link-flow stroke-success/80"
            : active === "queued"
              ? "stroke-warning/80"
              : "stroke-accent/45";
          const dotClass = active === "running"
            ? "fill-success"
            : active === "queued"
              ? "fill-warning"
              : "fill-accent/65";
          return (
            <g
              key={line.key}
              data-dept-link={`${line.from}:${line.to}`}
              data-dept-link-mode={line.mode}
              data-dept-link-active={active}
            >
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
                strokeWidth={active ? 2.25 : 1.75}
                strokeDasharray="6 5"
                className={strokeClass}
              />
              <circle cx={line.start.x} cy={line.start.y} r={3.5} className={dotClass} />
              <circle cx={line.end.x} cy={line.end.y} r={3.5} className={dotClass} />
            </g>
          );
        })}
      </svg>
      {lines.map((line) => {
        const active = activePairs?.get(departmentPairKey(line.from, line.to));
        const modeLabel = t(line.mode === "chiefs" ? "team.coordination.badgeChiefs" : "team.coordination.badgeAll");
        const statusLabel = active === "running" ? t("canvas.edge.running") : active === "queued" ? t("canvas.edge.queued") : null;
        return (
          <span
            key={`${line.key}:badge`}
            data-dept-link-badge={`${line.from}:${line.to}`}
            data-dept-link-active={active}
            style={{ left: line.label.x, top: line.label.y }}
            className={cn(
              "absolute inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-full border bg-panel/95 px-2 py-0.5 text-[10px] font-medium shadow-xs",
              active === "running"
                ? "border-success/35 text-success"
                : active === "queued"
                  ? "border-warning/35 text-warning"
                  : "border-accent/25 text-accent",
            )}
          >
            {active && (
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", active === "running" ? "animate-pulse bg-success" : "bg-warning")}
              />
            )}
            <span>{statusLabel ? `${modeLabel} · ${statusLabel}` : modeLabel}</span>
          </span>
        );
      })}
    </div>
  );
}
