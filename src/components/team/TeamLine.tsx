import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { formatTime } from "@/state/store";
import { joinedCorners, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_USER_BUBBLE, TEAM_STACKED, type BubbleJoin } from "../chat-bubble";
import { MESSAGE_ROW, MessageActions, type MessageMenuItem } from "../MessageActions";

/** The room a bot's chat keeps for its working line, so every conversation rests at the same height. */
export const TEAM_REST_PX = 32;

const ALONE: BubbleJoin = { above: false, below: false };

export function TeamLine({ mine, by, at, menu, actions, join = ALONE, bare = false, below, children, className }: {
  mine: boolean;
  /** Who wrote it, where no name is drawn over it. */
  by?: string;
  at: number;
  /** What its menu offers; `actions` instead where it has more than a menu. */
  menu?: MessageMenuItem[];
  actions?: ReactNode;
  join?: BubbleJoin;
  /** What it says fills the row and draws its own surfaces: a table, a picture. */
  bare?: boolean;
  below?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const beside = actions ?? (menu && menu.length > 0 && <MessageActions side={mine ? "user" : "bot"} time={formatTime(at)} menu={menu} />);
  return (
    <div {...{ [MESSAGE_ROW]: "" }} data-look={mine ? "message-user" : "message-bot"}
      className={cn("group flex w-full min-w-0 flex-col has-[[data-shown=true]]:relative has-[[data-shown=true]]:z-20", mine ? "items-end" : "items-start", join.above && TEAM_STACKED)}>
      {!join.above && (mine || by) && <span data-line-by="" className="sr-only">{mine ? t("chat.you") : by}</span>}
      <div className={cn("relative flex w-full items-center gap-1.5 has-[[data-force-open]]:max-md:pb-9 has-[[data-force-open]]:touch:pb-9", mine ? "justify-end" : "justify-start")}>
        {mine && <><Time at={at} className="me-2" />{beside}</>}
        <div dir="auto" data-chat-bubble="simple" data-look={mine ? "user-bubble" : "bot-bubble"}
          className={cn(bare ? "w-full text-ink" : cn("w-fit [overflow-wrap:anywhere]", SIMPLE_BUBBLE_MAX, mine ? cn(SIMPLE_USER_BUBBLE, "text-ink") : SIMPLE_BOT_BUBBLE, joinedCorners(mine ? "end" : "start", join)), className)}>
          {children}
        </div>
        {!mine && <>{beside}<Time at={at} className="ms-2" /></>}
      </div>
      {below}
    </div>
  );
}

function Time({ at, className }: { at: number; className: string }) {
  return <span className={cn("select-none self-end whitespace-nowrap pb-2.5 text-[13px] leading-5 tabular-nums text-ink-tertiary opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 touch:hidden", className)}>{formatTime(at)}</span>;
}
