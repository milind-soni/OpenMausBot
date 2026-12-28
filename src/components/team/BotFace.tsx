import type { ComponentProps } from "react";
import { Pencil } from "lucide-react";

import { BotAvatar } from "../Avatar";

/** A mascot is drawn inside its box, so its box is larger for it to weigh the same as a round face of `size`. Its name
 * stands beside it in every place, so the picture says nothing of its own. */
export function BotFace({ size = 36, label = "", ...avatar }: ComponentProps<typeof BotAvatar>) {
  const room = Math.round(size / 14);
  return <span className="flex shrink-0" style={{ margin: -room }}><BotAvatar {...avatar} label={label} size={size + 2 * room} /></span>;
}

/** The large face on the button that changes how a bot looks. */
export const FaceToEdit = (avatar: Omit<ComponentProps<typeof BotAvatar>, "size" | "label">) => (
  <span className="relative flex shrink-0">
    <BotAvatar {...avatar} size={72} label="" />
    <span aria-hidden="true" className="absolute bottom-2 -end-2 flex size-6 items-center justify-center rounded-full bg-raised-hover text-ink-secondary"><Pencil size={14} strokeWidth={1.75} /></span>
  </span>
);
