import { cn } from "@/lib/cn";

export function RoutineOptionCheckbox({ label, help, checked, onChange, indented }: {
  label: string;
  help: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  indented: boolean;
}) {
  return (
    <label className={cn("flex items-start gap-3 rounded-xl border border-hairline/40 bg-inset/40 px-3.5 py-3", indented && "ml-8")}>
      <input type="checkbox" aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} className="mt-0.5 accent-accent" />
      <span>
        <span className="block text-[13px] font-medium text-ink">{label}</span>
        <span className="mt-1 block text-[11px] leading-relaxed text-ink-secondary">{help}</span>
      </span>
    </label>
  );
}
