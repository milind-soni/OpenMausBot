// Shorter words for the media tools and show_html, used only when an engine's tool list is still over its list budget
// after every schema is at its smallest (fitToolListForBudget). Each keeps what matters most: a clip costs money, is priced with
// quote first and is never made again without asking.
import { APP_TOOL_DEFINITIONS } from "./agents-app-tools.ts";
import { IMAGE_TOOL_DEFINITIONS } from "./agents-image-tools.ts";
import { SPEECH_TOOL_DEFINITIONS } from "./agents-speech-tools.ts";
import { VIDEO_TOOL_DEFINITIONS } from "./agents-video-tools.ts";

const SHORT: Readonly<Record<string, string>> = {
  generate_video: "Make a short video clip; it costs real money. Pass quote true first for the price. Never redo a failed or timed-out clip without asking.",
  generate_image: "Create one image from a description; the person sees it in the chat.",
  edit_image: "Change an image from an instruction; the person sees the result.",
  generate_speech: "Speak text in your voice into an audio file.",
  show_html: "Show a small self-contained web page in this chat: a diagram, mini app, game, calculator or report. Send html (inline style and script), jsx (one React component file with a default export) or path (a folder in your working folder with index.html). It runs sandboxed with no network requests, storage or popups: embed the data. Call again with its app_id to replace it. Never put secrets in it.",
};

/** A tool's short form, by name, with the full description it stands in for: a tool by the same name with other words
 * (another server's) is never shortened. */
export const SHORT_DESCRIPTIONS: ReadonlyMap<string, { full: string; short: string }> = new Map(
  [...IMAGE_TOOL_DEFINITIONS, ...VIDEO_TOOL_DEFINITIONS, ...SPEECH_TOOL_DEFINITIONS, ...APP_TOOL_DEFINITIONS].flatMap((tool) =>
    SHORT[tool.name] ? [[tool.name, { full: tool.description, short: SHORT[tool.name]! }] as const] : []),
);
