import type { ReactNode } from "react";
import { AlertTriangle, CircleAlert, Info } from "lucide-react";

import { cn } from "@/lib/cn";
import { ASK_SECONDARY_BUTTON } from "../AskCard";
import { ELEVATED_CARD } from "../elevated";

const ICON = { failed: AlertTriangle, partly: CircleAlert, quiet: Info };
const INK = { failed: "text-danger", partly: "text-warning", quiet: "text-ink-tertiary" };

/** What the app itself says in a chat, such as why an answer stopped: its words, and at most one thing to press. Only the
 * icon has a colour, so a failure reads like every other card. */
export function TeamNote({ tone, words, action, children, ...rest }: {
  tone: keyof typeof ICON;
  words: string;
  action?: { label: string; onPress: () => void } | null;
  children?: ReactNode;
  role?: "status";
} & Record<`data-${string}`, string | undefined>) {
  const Icon = ICON[tone];
  return (
    <div className="flex justify-start">
      <div data-team-note={tone} {...rest}
        className={cn("flex w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] flex-wrap items-center gap-x-4 gap-y-3 rounded-[18px] px-4 py-3 text-[15px] leading-[22px]", tone === "quiet" ? "text-ink-secondary" : "text-ink", ELEVATED_CARD)}>
        <div className="flex min-w-[min(100%,13rem)] flex-1 items-start gap-2.5">
          <Icon size={16} aria-hidden="true" className={cn("mt-[3px] shrink-0", INK[tone])} />
          <p dir="auto" className="min-w-0 [overflow-wrap:anywhere] first-letter:uppercase">{words}</p>
        </div>
        {action && <button type="button" onClick={action.onPress} className={cn(ASK_SECONDARY_BUTTON, "ms-auto")}>{action.label}</button>}
        {children && <div className="basis-full empty:hidden [&>:first-child]:mt-0">{children}</div>}
      </div>
    </div>
  );
}
