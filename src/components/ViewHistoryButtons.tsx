import { ChevronLeft, ChevronRight } from "lucide-react";

import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { stepViewHistory, useViewHistorySteps } from "@/hooks/use-view-history";

/** Advanced's quiet round top-row button. */
const QUIET_BUTTON = "flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

const STEPS = [
  { step: -1, name: "back", label: "viewHistory.back", key: "[", Icon: ChevronLeft },
  { step: 1, name: "forward", label: "viewHistory.forward", key: "]", Icon: ChevronRight },
] as const;

/** Back and Forward through the places the person opened (threads and pages), like a browser's: in the window frame's
 * top bar, or the sidebar's top row (`button`: that row's button look). Disabled while there is nowhere to go. */
export function ViewHistoryButtons({ button = QUIET_BUTTON, iconSize = 16 }: { button?: string; iconSize?: number }) {
  const steps = useViewHistorySteps();
  const mod = isMacPlatform() ? "⌘" : "Ctrl+";
  return <div data-view-history className="flex shrink-0 items-center gap-0.5">
    {STEPS.map(({ step, name, label, key, Icon }) => <button key={name} type="button" {...{ [`data-view-${name}`]: "" }}
      aria-label={t(label)} title={`${t(label)} (${mod}${key})`} disabled={!steps[name]} onClick={() => stepViewHistory(step)}
      className={`${button} disabled:pointer-events-none disabled:opacity-40`}>
      <Icon size={iconSize} aria-hidden="true" />
    </button>)}
  </div>;
}
