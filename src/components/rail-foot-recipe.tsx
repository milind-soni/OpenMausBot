import { cn } from "@/lib/cn";
import { meterBand, type MeterBand } from "@/lib/usage-meter";

export const RAIL_BUTTON = "relative flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
export const buttonClass = (open = false) => cn(RAIL_BUTTON, open && "bg-ink/[0.06] text-ink");

const DIAL_STROKE = 2;
const DIAL_INK: Record<MeterBand, string> = { ok: "text-ink-tertiary", near: "text-warning", full: "text-danger" };

export function UsageDial({ percent, size = 36, band, ink, inset = 0 }: { percent: number; size?: number; band?: MeterBand; ink?: string; inset?: number }) {
  const used = Math.max(0, Math.min(100, percent));
  const tone = band ?? meterBand(used);
  const middle = size / 2, radius = (size - DIAL_STROKE) / 2 - inset, length = 2 * Math.PI * radius;
  return (
    <svg aria-hidden="true" data-usage-dial={tone} width={size} height={size} viewBox={`0 0 ${size} ${size}`}
      className={cn("pointer-events-none absolute inset-0 size-full", ink ?? DIAL_INK[tone])}>
      <circle cx={middle} cy={middle} r={radius} fill="none" stroke="var(--color-ink)" strokeWidth={DIAL_STROKE} opacity={0.1} />
      {used > 0 && <circle cx={middle} cy={middle} r={radius} fill="none" stroke="currentColor" strokeWidth={DIAL_STROKE} strokeLinecap="round"
        strokeDasharray={`${Math.max(1.5, (length * used) / 100)} ${length}`} transform={`rotate(-90 ${middle} ${middle})`} />}
    </svg>
  );
}
