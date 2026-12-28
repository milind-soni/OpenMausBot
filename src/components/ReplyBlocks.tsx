import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import type { ReplyBlock } from "@/lib/formatted-reply";
import { joinedCorners, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, type BubbleJoin } from "./chat-bubble";

/** Simple mode's reply with cards: each run of prose is a bubble, and each table, task list and the reply's files stand
 * under it as cards of their own, on the bubble's start edge and as wide as a bubble may grow. The hover tray sits beside them. */
export function ReplyBlocks({ blocks, join, citation, tray, after, render }: {
  blocks: readonly ReplyBlock[];
  join?: BubbleJoin;
  citation: { messageId: string; ownerType: "bot" | "group"; ownerId: string; threadId: string };
  tray?: ReactNode;
  /** The reply's attachments, drawn under its last block. */
  after?: ReactNode;
  render: (text: string, start: number) => ReactNode;
}) {
  return (
    <div
      data-reply-blocks
      className="relative flex w-full items-center gap-1.5 has-[[data-force-open]]:max-md:pb-9 has-[[data-force-open]]:touch:pb-9"
      data-citation-source={citation.messageId}
      data-citation-owner-type={citation.ownerType}
      data-citation-owner={citation.ownerId}
      data-citation-thread={citation.threadId}
    >
      <div className={cn("flex w-full min-w-0 flex-col items-start gap-2", SIMPLE_BUBBLE_MAX)}>
        {blocks.map((block, index) => block.kind === "prose"
          ? <div key={index} data-chat-bubble="simple" data-reply-bubble className={cn("w-fit max-w-full", SIMPLE_BOT_BUBBLE, joinedCorners("start", { above: Boolean(join?.above), below: Boolean(join?.below) }))}>{render(block.text, block.start)}</div>
          : <div key={index} data-reply-card={block.kind} className="w-full min-w-0">{render(block.text, block.start)}</div>)}
        {after}
      </div>
      {tray}
    </div>
  );
}
