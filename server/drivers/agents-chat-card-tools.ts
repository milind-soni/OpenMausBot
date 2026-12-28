// The tools that put something the person sees into the chat or on their home screen: widgets, pages shown inline, pages
// published to a link, and widgets pinned to the home screen.
import { APP_TOOL_DEFINITIONS } from "./agents-app-tools.ts";
import { HOME_WIDGET_TOOL_DEFINITIONS } from "./agents-home-widget-tools.ts";
import { PAGE_TOOL_DEFINITIONS } from "./agents-pages-tools.ts";
import { WIDGET_TOOL_DEFINITIONS } from "./agents-widget-tools.ts";

export const CHAT_CARD_TOOL_DEFINITIONS = [...WIDGET_TOOL_DEFINITIONS, ...APP_TOOL_DEFINITIONS, ...PAGE_TOOL_DEFINITIONS, ...HOME_WIDGET_TOOL_DEFINITIONS];
