// Providers such as Grok narrate before tools.
import { memo, useEffect, useState, type ReactNode } from "react";
import { Check, ChevronRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { sameItems } from "@/state/store-select";
import { useMenuMotion } from "./MenuMotion";

type Props = {
  label: string;
  title?: string;
  forceOpen?: boolean;
} & ({ children: ReactNode; steps?: never; step?: never } | { steps: readonly Message[]; step: (message: Message) => ReactNode; children?: never });

const sameProps = (a: Props, b: Props) =>
  a.label === b.label && a.title === b.title && a.forceOpen === b.forceOpen && a.children === b.children && a.step === b.step &&
  (a.steps === b.steps || (a.steps !== undefined && b.steps !== undefined && sameItems(a.steps, b.steps)));

export const TurnNarrationRun = memo(function TurnNarrationRun({ label, title, forceOpen = false, children, steps, step }: Props) {
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  const panel = useMenuMotion(open);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-start">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          title={title ?? t(open ? "chat.narration.hide" : "chat.narration.show")}
          className="ui-pill"
        >
          <Check size={13} className="text-success" />
          <span>{label}</span>
          <ChevronRight
            size={13}
            className={cn(
              "transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </button>
      </div>
      {panel.shown && (
        <div
          data-open={panel.closing ? "false" : "true"}
          {...panel.exitProps}
          className="narration-accordion"
        >
          <div className="flex flex-col gap-2">
            {steps ? steps.map(step) : children}
          </div>
        </div>
      )}
    </div>
  );
}, sameProps);
