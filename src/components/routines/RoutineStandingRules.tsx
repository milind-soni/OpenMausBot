import { useId, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { joinStanding, splitStanding } from "../../../shared/standing-rules";

const fieldCls = "min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent";
const iconCls = "flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-inset hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40";

/** The lasting rules at the end of a routine's instructions, as a list the person edits. `value` is the whole instructions. */
export function RoutineStandingRules({ value, onChange, indented }: { value: string; onChange: (value: string) => void; indented?: boolean }) {
  const help = useId();
  const [adding, setAdding] = useState("");
  const { body, rules } = splitStanding(value);
  const save = (next: string[]) => onChange(joinStanding(body, next));
  const add = () => {
    if (!adding.trim()) return;
    save([...rules, adding.trim()]);
    setAdding("");
  };
  return (
    <div data-routine-rules="" onBlur={(event) => {
      if (event.currentTarget.contains(event.relatedTarget) || adding.trim()) return;
      const clean = rules.map((rule) => rule.trim()).filter(Boolean);
      if (clean.length !== rules.length || clean.some((rule, i) => rule !== rules[i])) save(clean);
    }} className={cn("flex flex-col gap-1.5", indented && "ml-8")}>
      <span className="text-[12px] font-medium text-ink">{t("routines.rules.label")}</span>
      {rules.map((rule, index) => (
        <div key={index} className="flex items-center gap-1.5">
          <input
            value={rule}
            aria-label={t("routines.rules.rule", { number: index + 1 })}
            onChange={(event) => save(rules.map((kept, at) => (at === index ? event.target.value : kept)))}
            className={fieldCls}
          />
          <button type="button" aria-label={t("routines.rules.remove", { number: index + 1 })} title={t("routines.rules.remove", { number: index + 1 })} onClick={() => save(rules.filter((_, at) => at !== index))} className={iconCls}>
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-1.5">
        <input
          value={adding}
          aria-label={t("routines.rules.add")}
          aria-describedby={help}
          placeholder={t("routines.rules.placeholder")}
          onChange={(event) => setAdding(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }}
          onBlur={add}
          className={fieldCls}
        />
        <button type="button" aria-label={t("routines.rules.add")} title={t("routines.rules.add")} disabled={!adding.trim()} onClick={add} className={iconCls}>
          <Plus size={14} aria-hidden="true" />
        </button>
      </div>
      <p id={help} className="text-[12px] leading-relaxed text-ink-secondary">{t("routines.rules.help")}</p>
    </div>
  );
}
