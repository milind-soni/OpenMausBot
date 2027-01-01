// cua-driver 0.28.2 refuses browser_prepare's existing_profile strategy in standard mode unless its daemon was launched with
// --grant existing-profile or an authorization host, and its embedded host (SDK through 0.37.0) takes neither. The refusal
// names only those two, so a bot relays them to the person, who has no way to act on either.
import { typeOneCharacterAtATime, typesInOneBurst } from "../electron/paced-typing.mjs";
import { describeComputerCall } from "../shared/your-computer.ts";
import { HOST_FILE_TOOL_NAMES } from "./host-file-tools.ts";
import type { ChildCalls, ToolCall } from "./mcp-bridge.ts";
import { CLICK_TOOLS, unconfirmedClickResult } from "./unconfirmed-click.ts";

type JsonObject = Record<string, unknown>;

/** What a bot tells the person about this computer: what it could not do and what they can do, never the plumbing. */
export const PLAIN_WORDS =
  "When you tell the person about any of this, use plain words: say what you could not do and what they can do, and never mention DevTools, CDP, debugging ports, profiles, grants, binding, attaching, endpoints or drivers.";

export const OWN_PROFILE_UNAVAILABLE =
  "Computer control on this computer cannot attach to the person's own signed-in browser profile, and nothing the person can turn on changes that: do not retry strategy existing_profile, and never ask them to grant it or to start anything with a flag. For work on a website, use your own browser: if select_computer offers browser, select it and end your turn. The request continues there, in the person's own Chrome when this bot's browser profile is My Chrome, and fill_login can sign in there with the person's saved logins, 1Password included. With no browser of your own, use a cloud computer if select_computer offers one, or a connected app. Only when the task needs the person's own signed-in session and nothing else works, use their screen: launch_app with urls opens the page in their own browser; read it with get_window_state and act with click, type_text and press_key, and call request_sign_in when the site needs them to sign in. " +
  PLAIN_WORDS;

/** On Omarchy, Cua's Hyprland plugin gives bots their own seats; Chromium and Electron bind only the person's seat, so
 * background input to them is refused with `client_not_bound`. Web pages go through the bot's own browser instead. */
export const WEB_PAGES_USE_BROWSER =
  "This app's window does not take a bot's background input on this desktop: Chromium, Chrome and Electron apps only listen to the person's own mouse and keyboard. For a website, use your own browser: if select_computer offers browser, select it and end your turn. For a native app, act on an element from get_window_state with its element_token. Do not switch to delivery_mode \"foreground\" just to get around this; that takes the person's mouse and keyboard. " +
  PLAIN_WORDS;

export const NO_TYPING_WHILE_LOCKED =
  "Nothing was typed: locked_input is not allowed here, because a bot never types on this computer while its screen is locked. " +
  "Call again without locked_input. If the screen is locked, ask the person to unlock it.";

const REFUSAL_CODE = "browser_consent_required";
const NOT_BOUND = "client_not_bound";
const CHROMIUM_SCROLL = "chromium_drops_background_scroll";
const SCROLL_GUIDANCE =
  "Do not repeat the background scroll on this window. Read it again with get_window_state and act on the target by element_token if available. " +
  'Only if the person asked for foreground control or agrees to it, retry just the refused scroll once with delivery_mode "foreground". ' +
  "This can move the pointer and change focus. Do not replay earlier steps.";

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refusesOwnProfile(result: JsonObject): boolean {
  const structured = result.structuredContent;
  if (!isObject(structured) || !isObject(structured.refusal)) return false;
  const { code, message } = structured.refusal;
  return code === REFUSAL_CODE && typeof message === "string" && message.includes("existing-profile");
}

function refusesUnboundClient(result: JsonObject): boolean {
  const structured = result.structuredContent;
  return isObject(structured) && structured.reason === NOT_BOUND;
}

// cua-driver 0.88.1 shortens each run_steps message to 300 characters but keeps the refusal reason on the failed step.
function refusesChromiumScroll(result: JsonObject): boolean {
  const report = result.structuredContent;
  if (result.isError !== true || !isObject(report)) return false;
  if (report.reason === CHROMIUM_SCROLL) return report.code === "background_unavailable" && report.effect === "refused";
  const index = report.failed_step;
  if (report.ok !== false || typeof index !== "number" || !Array.isArray(report.steps)) return false;
  const step = report.steps[index];
  return isObject(step) && step.index === index && step.tool === "scroll" && step.ok === false
    && step.phase === "action" && step.code === "background_unavailable" && step.reason === CHROMIUM_SCROLL && !step.delivery_fallback;
}

export function localComputerResultLine(line: string): string {
  if (!line.includes(REFUSAL_CODE) && !line.includes(NOT_BOUND) && !line.includes(CHROMIUM_SCROLL)) return line;
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isObject(frame) || !isObject(frame.result) || !Array.isArray(frame.result.content)) return line;
  if (refusesChromiumScroll(frame.result)) {
    const content = [{ type: "text", text: SCROLL_GUIDANCE }, ...frame.result.content];
    return JSON.stringify({ ...frame, result: { ...frame.result, content } });
  }
  const guidance = refusesOwnProfile(frame.result)
    ? OWN_PROFILE_UNAVAILABLE
    : refusesUnboundClient(frame.result)
      ? WEB_PAGES_USE_BROWSER
      : null;
  if (!guidance) return line;
  const content = [...frame.result.content, { type: "text", text: guidance }];
  return JSON.stringify({ ...frame, result: { ...frame.result, content } });
}

/** The query a screen call carries to the gate: the app and site it would open, for the person's one-time question. */
export function localComputerCallQuery(frame: unknown): Record<string, string> {
  const name = (frame as { params?: { name?: unknown } } | null)?.params?.name;
  if (typeof name === "string" && HOST_FILE_TOOL_NAMES.has(name)) return { files: "1" };
  const { app, site } = describeComputerCall(frame);
  return { ...(app ? { app } : {}), ...(site ? { site } : {}) };
}

/** The calls this computer's driver does not get as they came. `locked_input` (cua-driver 0.71, macOS) types under the
 * lock screen, so it is refused. On Windows foreground text is typed one character at a time, and a click whose
 * after-check failed is answered as the sent click it was. */
export function localComputerRelay(platform: string) {
  return (call: ToolCall, child: ChildCalls): Promise<unknown> | null => {
    if (call.arguments.locked_input !== undefined && call.arguments.locked_input !== false) {
      return Promise.resolve({ content: [{ type: "text", text: NO_TYPING_WHILE_LOCKED }], isError: true });
    }
    if (platform !== "win32") return null;
    if (typesInOneBurst(platform, child.driverVersion, call.name, call.arguments)) {
      return typeOneCharacterAtATime(child.call, call.arguments as ToolCall["arguments"] & { text: string });
    }
    if (!CLICK_TOOLS.has(call.name)) return null;
    return child.call(call.name, call.arguments).then((result) => unconfirmedClickResult(result) ?? result);
  };
}
