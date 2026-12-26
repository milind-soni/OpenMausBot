import { useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { nextRename } from "@/lib/rename";
import { imeComposing } from "@/lib/send-key";

/** A thread's title being renamed in place, as the sidebar's thread row does it: Enter or leaving the field saves,
 * Escape keeps the old title. `onDone` gets the new title (or null when unchanged) and `refocus` when a key ended it. */
export function ThreadRenameField({ title, label, onDone, className }: { title: string; label?: string; onDone: (title: string | null, refocus?: boolean) => void; className?: string }) {
  const [draft, setDraft] = useState(title);
  const finished = useRef(false);
  const finish = (save: boolean, refocus: boolean) => {
    if (finished.current) return;
    finished.current = true;
    onDone(save ? nextRename(title, draft) : null, refocus);
  };
  return <input autoFocus value={draft} maxLength={80} aria-label={label ?? t("task.renameAria")} dir="auto"
    onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)}
    onClick={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()}
    onBlur={() => finish(true, false)}
    onKeyDown={(event) => {
      if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
      if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); finish(true, true); }
      else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(false, true); }
    }}
    className={cn("min-w-0 rounded border border-accent/50 bg-inset px-2 py-1 text-[13px] text-ink outline-none", className)} />;
}
