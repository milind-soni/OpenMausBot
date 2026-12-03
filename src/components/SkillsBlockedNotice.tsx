import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function SkillsBlockedNotice({ names, library = false, className }: { names: readonly string[]; library?: boolean; className?: string }) {
  if (!names.length) return null;
  return (
    <div role="status" className={cn("rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] leading-relaxed text-warning", className)}>
      {names.length === 1
        ? t(library ? "skills.library.blocked.one" : "skills.blocked.one", { name: names[0]! })
        : t(library ? "skills.library.blocked.many" : "skills.blocked.many", { count: names.length, names: names.join(", ") })}
    </div>
  );
}
