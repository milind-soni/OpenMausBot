// The agents catalog's media tools, one entry each: images, clips and voiceovers are made by the server's own routes.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";
import { callImageTool, IMAGE_TOOL_NAMES } from "./agents-image-tools.ts";
import { callVideoTool, VIDEO_TOOL_NAMES } from "./agents-video-tools.ts";

export const MEDIA_TOOL_NAMES: ReadonlySet<string> = new Set([...IMAGE_TOOL_NAMES, ...VIDEO_TOOL_NAMES]);

export function callMediaTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  return VIDEO_TOOL_NAMES.has(name) ? callVideoTool(args, context) : callImageTool(name, args, context);
}
