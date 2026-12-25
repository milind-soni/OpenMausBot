import { useId } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";

/** One of the two answers to a dialog's question. */
export function ChoiceCard({ group, Icon, title, line, chosen, onChoose }: { group: string; Icon: LucideIcon; title: string; line: string; chosen: boolean; onChoose: () => void }) {
  const lineId = useId();
  return (
    <label className={cn("relative flex cursor-pointer flex-col rounded-xl border-[1.25px] px-3 pb-2.5 pt-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
      chosen ? "border-ink bg-panel" : "border-ink/10 hover:border-ink/25")}>
      <input type="radio" name={group} checked={chosen} onChange={onChoose} aria-label={title} aria-describedby={lineId} className="sr-only" />
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" className={chosen ? "text-ink" : "text-ink-secondary"} />
      <span className={cn("mt-2 text-[15px] leading-5", chosen ? "text-ink" : "text-ink-secondary")}>{title}</span>
      <span id={lineId} className={cn("text-pretty break-words text-[13px] leading-4", chosen ? "text-ink-secondary" : "text-ink-tertiary")}>{line}</span>
    </label>
  );
}
