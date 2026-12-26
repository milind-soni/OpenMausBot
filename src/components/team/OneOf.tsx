import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { SHEET_ROW } from "../bot-access/ShareControls";
import { RoundCheck } from "./BotChoices";
import { PAGE_SIDE, ROW_LINE } from "./look";

/** One of several people, or everyone, of whom one is chosen. The list keeps the chosen row whole as the arrow keys move. */
export function OneOf({ of, value, face, name, line, chosen, onChoose, ...data }: {
  /** What the choice is called among the page's radios. */
  of: string;
  value: string;
  face: ReactNode;
  name: string;
  line?: string;
  chosen: boolean;
  onChoose: () => void;
} & Record<`data-${string}`, string>) {
  return (
    <label {...data} className={cn(SHEET_ROW, "relative h-auto min-h-12 w-full cursor-pointer rounded-xl py-1 pe-[9px] hover:bg-ink/[0.045] has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-focus")}>
      <input type="radio" name={of} value={value} checked={chosen} onChange={onChoose} className="sr-only scroll-my-6" />
      {face}
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" className={cn("text-pretty break-words text-[15px] leading-5 text-ink", PAGE_SIDE)}>{name}</span>
        {line && <span className={ROW_LINE}>{line}</span>}
      </span>
      <RoundCheck checked={chosen} />
    </label>
  );
}
