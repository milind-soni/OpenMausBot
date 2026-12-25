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
/** How long one frame of a working face lasts. */
export const FACE_MS = 420;

const inkOn = (colour: number): number => (luminance(colour) > 0.36 ? 0x1e2833 : 0xffffff);
const eyesOf = (mood: Mood, tick: number): string => EYES[mood][tick % EYES[mood].length]!;

/** The maus in one row: two eyes on the bot's colour. A working one blinks as `tick` counts. */
export const face = (colour: number, mood: Mood = "idle", tick = 0): Line =>
  [span("▐", { fg: colour }), span(eyesOf(mood, tick), { fg: inkOn(colour), bg: colour }), span("▌", { fg: colour })];

/** A room as one face its first two members share, half in the colour of each. */
export function sharedFace([left = 0x8a8f98, right = left]: readonly number[], mood: Mood = "idle", tick = 0): Line {
  const [one, other] = eyesOf(mood, tick);
  return [span("▐", { fg: left }), span(one!, { fg: inkOn(left), bg: left }), span(other!, { fg: inkOn(right), bg: right }), span("▌", { fg: right })];
}
