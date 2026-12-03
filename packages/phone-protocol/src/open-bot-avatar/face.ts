/**
 * MausBot: per-body face styling the stock engine lacks, keyed by definition id: an eye shape,
 * a band or face window behind the eyes, colour regions drawn on the face (traced faces), and
 * no mouth. A body without an entry draws exactly as before.
 */
export interface Face {
  /**
   * Fixed colours for body parts by index (outline subpaths in path order); the rest take the
   * body colour. A face set into a hood is a hole in the hood filled by its own part.
   */
  parts?: Record<number, string>;
  /** Parts painted in the body colour mixed this far towards white (0..1), or towards near-black when negative (-1..0), so each bot keeps its colour there too. */
  tints?: Record<number, number>;
  /** The eye shape while the bot is working, in place of `eye` (sized by workW/workH). */
  workEye?: 'angry' | 'round' | 'wink' | 'none';
  workW?: number;
  workH?: number;
  /** Eye colour when the host sets none. */
  ink?: string;
  /** Eye size in viewBox units, in place of the ew/eh multipliers. */
  eyeW?: number;
  eyeH?: number;
  /** Rest facing straight ahead instead of the engine's slight turn (a front-view drawing). */
  front?: boolean;
  /** false hides our smile. */
  mouth?: boolean;
  /** angry: slanted lens, mirrored; round: oval dots; wink: left dot, right slanted dash; none: no engine eyes (the face is in the outline or the marks). */
  eye?: 'angry' | 'round' | 'wink' | 'none';
  /** Eye size multipliers on the stock pill (width, height). */
  ew?: number;
  eh?: number;
  /** Colour regions drawn on the face plane, in order (viewBox units). */
  marks?: { d: string; color: string }[];
  /** A band or face window behind the eyes (viewBox units). */
  band?: { x: number; y: number; w: number; h: number; r?: number; color: string };
  /**
   * Thinking and blocked keep the head and show their mark in place of the eyes (three dots, an
   * exclamation mark) instead of the body giving way to it. Size is the dots' radius, viewBox units.
   */
  visorMarks?: number;
  /** Parts that meet edge to edge (a face and its hair) are colour regions of one solid; see volume.ts sharedSolid. */
  solid?: boolean;
  /** Largest turn either way, radians: past it a deep head's thin peaks break into steps. */
  maxTurn?: number;
}

export const FACES = new Map<string, Face>();
