import type { AppDocument } from "../shared/app.ts";
import { createAppBridge, type AppHostContext, type JsonRpcMessage } from "../shared/app-frame/bridge.ts";
import { PAGE_IN_REPLY_MAX_HEIGHT } from "../shared/app-frame/page-rules.ts";
import { APP_ON_CHAT_VARIABLES, APP_THEME_VARIABLES, resolveThemeVariables, STOCK_SKIN_TOKENS } from "../shared/app-frame/theme-variables.ts";
import { withStateValue } from "./app-state.ts";

/** In the message of a call that a check does not make: a page's error that only repeats it is not the page's fault. */
export const NOT_IN_A_CHECK = "is not called while a page is only being checked";

/** What the reply's frame tells a page about itself, in the stock skin and on the chat's ground. */
export function checkHostContext(width: number, theme: "light" | "dark"): AppHostContext {
  const tokens: Record<string, string> = STOCK_SKIN_TOKENS[theme];
  const lookup = (token: string) => tokens[token] ?? "";
  return {
    theme,
    styles: { variables: { ...resolveThemeVariables(lookup, APP_THEME_VARIABLES), ...resolveThemeVariables(lookup, APP_ON_CHAT_VARIABLES) } },
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    containerDimensions: { width, maxHeight: PAGE_IN_REPLY_MAX_HEIGHT },
  };
}

export interface CheckBridge {
  receive(message: unknown): void;
  close(): void;
}

/** The reply's bridge for a page nobody has seen: it answers as the reply would to a page nobody has clicked in, keeps the
 * page's state for this check only and changes nothing. Security: a turn may check a page without asking anyone, so a page
 * being checked reaches neither the bot's data nor a connected app, which that turn may have to ask for. */
export function createCheckBridge(input: {
  doc: AppDocument; width: number; theme: "light" | "dark"; post(message: JsonRpcMessage): void;
  /** The height the reply would give the page's frame, each time the page says its size. */
  resize(height: number): void;
}): CheckBridge {
  const frame = {};
  let state: Record<string, unknown> = {};
  const bridge = createAppBridge({
    doc: input.doc,
    hostContext: checkHostContext(input.width, input.theme),
    hostVersion: "check",
    source: () => frame,
    adapter: {
      post: (message) => input.post(message),
      callRpc: async (method, params) => {
        const key = String(params.key);
        if (method === "mausbot/state/keys") return { keys: Object.keys(state) };
        if (method === "mausbot/state/get") return Object.hasOwn(state, key) ? { value: state[key] } : {};
        if (method === "mausbot/state/set") {
          const next = withStateValue(state, key, params.value);
          if (!next.ok) throw new Error(next.error);
          state = next.value;
          return {};
        }
        throw new Error(`${method.replaceAll("/", ".")} ${NOT_IN_A_CHECK}`);
      },
      sendMessage: async () => {},
      openLink: () => {},
      setContext: () => {},
      resize: (height) => input.resize(height),
      engaged: () => false,
      teardownRequested: () => {},
      now: () => Date.now(),
    },
  });
  return { receive: (data) => bridge.handleMessage({ source: frame, data }), close: () => bridge.dispose() };
}
