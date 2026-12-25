import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { imeComposing } from "@/lib/send-key";

/** Words that turn into a field where they stand. Enter or leaving saves; Escape puts the old words back. */
export function InlineText({ value, name, placeholder, maxLength, required = false, className, clamp = "line-clamp-3 text-pretty", onSave, ...rest }: {
  value: string;
  /** What the field is called. */
  name: string;
  placeholder?: string;
  maxLength: number;
  required?: boolean;
  className?: string;
  /** How much of long words shows before they are edited. */
  clamp?: string;
  onSave: (value: string) => void;
  "data-edit": string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;
  const field = useRef<HTMLTextAreaElement>(null), button = useRef<HTMLButtonElement>(null), returns = useRef(false);
  useLayoutEffect(() => {
    if (!field.current) return;
    field.current.style.height = "auto";
    field.current.style.height = `${field.current.scrollHeight}px`;
  }, [draft]);
  useEffect(() => {
    if (editing) field.current?.select();
    else if (returns.current) button.current?.focus();
    returns.current = false;
  }, [editing]);
  const finish = (save: boolean) => {
    const next = (draft ?? "").replace(/\s*\n\s*/g, " ").trim();
    setDraft(null);
    if (save && next !== value.trim() && (next || !required)) onSave(next);
  };
  if (draft === null) {
    return (
      <button ref={button} type="button" {...rest} aria-label={`${name}: ${value || placeholder || ""}`} onClick={() => setDraft(value)}
        className={cn("max-w-full rounded-lg px-2 py-0.5 outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10", className)}>
        <span dir="auto" className={cn("[overflow-wrap:anywhere]", clamp)}>{value || placeholder}</span>
      </button>
    );
  }
  return (
    <textarea ref={field} autoFocus rows={1} dir="auto" {...rest} aria-label={name} placeholder={placeholder} maxLength={maxLength} value={draft}
      onChange={(event) => setDraft(event.target.value)} onBlur={() => finish(true)}
      onKeyDown={(event) => {
        if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        returns.current = true;
        finish(event.key === "Enter");
      }}
      className={cn("block w-full resize-none overflow-hidden rounded-lg bg-ink/[0.045] px-2 py-0.5 outline-none placeholder:text-ink-tertiary", className, "touch:text-[16px]")} />
  );
}
