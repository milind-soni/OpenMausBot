import type { ComponentProps } from "react";

import { BotAvatar } from "../Avatar";

/** A mascot is drawn inside its box, so its box is larger for it to weigh the same as a round face of `size`. Its name
 * stands beside it in every place, so the picture says nothing of its own. */
export function BotFace({ size = 36, label = "", ...avatar }: ComponentProps<typeof BotAvatar>) {
  const room = Math.round(size / 14);
  return <span className="flex shrink-0" style={{ margin: -room }}><BotAvatar {...avatar} label={label} size={size + 2 * room} /></span>;
}
