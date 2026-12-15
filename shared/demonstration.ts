// A screen recording made with Show and tell (Mac): what the person did while it ran, as steps on the recording's own
// clock, and what they said. Sent with their message as one `pointed` item of kind "demonstration"; the frames chosen
// from the video go as the message's pictures, each step naming its own. Every string but `kind` and `picture` is
// another app's word or a machine's hearing of the person, so the server hands it on only inside a records block.

export const DEMONSTRATION_LIMITS = {
  steps: 200,
  text: 200,
  app: 80,
  window: 200,
  role: 40,
  picture: 200,
  narration: 4_000,
  /** Frames one recording sends. */
  pictures: 10,
  /** The recording stops itself after 15 minutes; a little more for the time it takes to stop. */
  duration: 16 * 60_000,
  coordinate: 100_000,
} as const;

/** The longest a recording runs before it stops by itself. */
export const DEMONSTRATION_MAX_MS = 15 * 60_000;

/**
 * click: a mouse button went down on `text` (the element's words). type: what was typed into one field, "(hidden)" for
 * a password field. key: a shortcut such as "⌘S". scroll: "up", "down", "left" or "right". app: the app in front
 * changed. point: the person drew a trail with Control-Option held, ending on `text`. mark: they held Control-Option
 * still on `text`.
 */
export type DemonstrationStepKind = "click" | "type" | "key" | "scroll" | "app" | "point" | "mark";

export const DEMONSTRATION_STEP_KINDS: ReadonlySet<DemonstrationStepKind> = new Set(["click", "type", "key", "scroll", "app", "point", "mark"]);

export interface DemonstrationStep {
  kind: DemonstrationStepKind;
  /** Milliseconds from the start of the recording. */
  at: number;
  app?: string;
  window?: string;
  text?: string;
  /** The accessibility role of the element clicked or pointed at. */
  role?: string;
  /** Where, in display points from the top left of the recorded display. */
  x?: number;
  y?: number;
  /** The file name of this moment's frame, attached to the same message. */
  picture?: string;
}

export interface DemonstrationPick {
  kind: "demonstration";
  /** How long the recording ran, in milliseconds. */
  duration: number;
  /** The recorded display, in points. */
  display: { width: number; height: number };
  steps: DemonstrationStep[];
  /** What the person said while recording, heard on their Mac by a local model. */
  narration?: string;
  note?: string;
}

const cut = (text: string, limit: number) => Array.from(text).slice(0, limit).join("");
const optional = (text: string | undefined, limit: number) => (text?.trim() ? { text: cut(text, limit) } : {});

/** A recording cut to what a send may carry (the server refuses more), so a long one never fails a send. */
export function clipDemonstration(pick: DemonstrationPick): DemonstrationPick {
  const L = DEMONSTRATION_LIMITS;
  return {
    kind: "demonstration",
    duration: Math.max(0, Math.min(L.duration, Math.round(pick.duration))),
    display: pick.display,
    steps: pick.steps.slice(0, L.steps).map((step) => ({
      kind: step.kind,
      at: Math.max(0, Math.min(L.duration, Math.round(step.at))),
      ...(step.app?.trim() ? { app: cut(step.app, L.app) } : {}),
      ...(step.window?.trim() ? { window: cut(step.window, L.window) } : {}),
      ...optional(step.text, L.text),
      ...(step.role?.trim() ? { role: cut(step.role, L.role) } : {}),
      ...(step.x !== undefined && step.y !== undefined ? { x: step.x, y: step.y } : {}),
      ...(step.picture ? { picture: step.picture } : {}),
    })),
    ...(pick.narration?.trim() ? { narration: cut(pick.narration.trim(), L.narration) } : {}),
    ...(pick.note?.trim() ? { note: pick.note } : {}),
  };
}

/** The pictures a recording names, in step order. */
export function demonstrationPictures(pick: Pick<DemonstrationPick, "steps">): string[] {
  return pick.steps.flatMap((step) => (step.picture ? [step.picture] : []));
}

/** "1:05" for 65,000 ms. */
export function demonstrationClock(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
