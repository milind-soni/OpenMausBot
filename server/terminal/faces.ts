import { MAUS_COLORS } from "../../shared/maus-colors.ts";
import type { MausColor } from "../../shared/wire.ts";
import { span, type Line } from "./style.ts";
import { luminance } from "./theme.ts";

/** A bot's body colour: its own tint, else its named one. */
export function botColour(bot: { color?: string; mascotBodyColor?: string | null }): number {
  const tint = /^#[0-9a-f]{6}$/i.test(bot.mascotBodyColor ?? "") ? bot.mascotBodyColor! : MAUS_COLORS[bot.color as MausColor] ?? MAUS_COLORS.green;
  return Number.parseInt(tint.slice(1), 16);
}

export type Mood = "idle" | "working" | "waiting" | "failed" | "paused";

const EYES: Record<Mood, readonly string[]> = {
  idle: ["••"], working: ["••", "••", "••", "••", "••", "--"], waiting: ["••"], failed: ["××"], paused: ["--"],
};

export const FACE_WIDTH = 4;

/** The maus in one row: two eyes on the bot's colour. A working one blinks as `tick` counts. */
export function face(colour: number, mood: Mood = "idle", tick = 0): Line {
  const frames = EYES[mood];
  const eyes = frames[tick % frames.length]!;
  const ink = luminance(colour) > 0.36 ? 0x1e2833 : 0xffffff;
  return [span("▐", { fg: colour }), span(eyes, { fg: ink, bg: colour }), span("▌", { fg: colour })];
}
