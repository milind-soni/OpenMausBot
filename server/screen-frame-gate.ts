import { createHash } from "node:crypto";

import { screenPictureTool, screenSurfaceForTool, screenTouchingTool } from "../shared/tool-surface.ts";
export { screenPictureTool, screenSurfaceForTool, screenTouchingTool };

export function screenFrameHash(png: string): string {
  return createHash("sha256").update(png).digest("hex");
}

export function settledFrameIsNews(shownFrameHash: string | undefined, png: string): boolean {
  return shownFrameHash === undefined || screenFrameHash(png) !== shownFrameHash;
}

