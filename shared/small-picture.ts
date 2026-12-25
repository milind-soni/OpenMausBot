/** The short sides, in pixels, a stored picture can be asked for in: `?side=` on the routes that serve one. A server
 * that does not know the parameter, or cannot make the copy without losing something, answers with the picture itself. */
export const SMALL_PICTURE_SIDES = [288, 768] as const;
export type SmallPictureSide = (typeof SMALL_PICTURE_SIDES)[number];

export const smallPictureSide = (value: unknown): SmallPictureSide | null =>
  typeof value === "string" || typeof value === "number" ? SMALL_PICTURE_SIDES.find((side) => String(side) === String(value)) ?? null : null;
