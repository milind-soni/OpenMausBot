// A bot's colour as a flat fill with ink that clears WCAG AA on it, and as the soft tint of the person's bubble.

import type { CSSProperties } from "react";
import { contrastRatio, fromOklch, toOklch } from "./color-contrast";
import { MAUS_COLORS, type MausColor } from "./mascot";

const WHITE = "#ffffff";
const INK = "#101410";
/** Body text. 15px is normal text, so the bar is 4.5:1, not the large-text 3:1. */
export const BUBBLE_TEXT_MIN = 4.5;
const LIGHT_END_MIN = 4.6;

const YELLOW_HUES = { from: 65, to: 115 };

export type UserBubbleTone = { background: string; ink: string };

function brightestCarrying(ink: string, c: number, h: number): string {
  let lo = 0.2;
  let hi = 0.95;
  let best = fromOklch({ l: lo, c, h });
  for (let step = 0; step < 24; step += 1) {
    const mid = (lo + hi) / 2;
    const candidate = fromOklch({ l: mid, c, h });
    if (contrastRatio(candidate, ink) >= LIGHT_END_MIN) {
      best = candidate;
      lo = mid;
    } else hi = mid;
  }
  return best;
}

/** The saturated fill a bot's own button wears (bot-button.ts): white ink, or dark ink on a yellow kept bright. */
export function userBubbleTone(color: MausColor): UserBubbleTone {
  const palette = MAUS_COLORS[color];
  const { c, h } = toOklch(palette);
  if (h >= YELLOW_HUES.from && h <= YELLOW_HUES.to) return { background: fromOklch({ l: 0.8, c: c * 1.1, h: h + 2 }), ink: INK };
  const turn = h < 90 ? -8 : h >= 270 ? -12 : 12;
  return { background: contrastRatio(WHITE, palette) >= BUBBLE_TEXT_MIN ? palette : brightestCarrying(WHITE, c * 1.05, h - turn / 2), ink: WHITE };
}

/** The person's bubble in the bot's colour. The stylesheet mixes this hue softly into the thread's surface
 * (`.user-bubble-colored`), since only it knows the skin. */
export function userBubbleStyle(color: MausColor): CSSProperties {
  return { "--bubble-hue": MAUS_COLORS[color] } as CSSProperties;
}
