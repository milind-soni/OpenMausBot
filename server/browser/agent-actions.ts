import { BROWSER_CONTROL_REFUSAL, BROWSER_INTERRUPTED, BROWSER_RESTART_TOOL, TransportError } from "../browser-lost-call.ts";
import type { RefIndex } from "../browser-steps.ts";
import { DriverError, UnconfirmedInput } from "./cdp/errors.ts";
import { parseSelector } from "./cdp/selectors.ts";
import { nestedHover, shadowFieldRef, verifiedAction, type PointerAction } from "./agent-pointer.ts";
import type { AgentCommand } from "./agent-tab.ts";
import { agentBrowserSelector, type agentBrowserText, targetCheck, targetRefusal } from "./agent-selector.ts";

const BROWSER_RESTART_TOOL_SPEC = {
  name: BROWSER_RESTART_TOOL,
  description: "Close and restart your browser. Use this only when a browser tool says the browser must be restarted, or it stays busy after a call that did not answer. Every open tab is closed and unsaved page state such as form input is lost; sign-ins stay unless it is a temporary browser. Afterwards open the page you need again and check whether the interrupted action already happened before repeating it.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
export const BROWSER_UPLOAD_TOOL = "agent_browser_upload";
export const BROWSER_HOVER_TOOL = "agent_browser_hover";
/** agent-browser 0.37.0 offers upload and hover only in its 156-tool "all" profile, so OMB runs these two through the daemon's relay. */
const RELAYED_TOOL_SPECS = [
  {
    name: BROWSER_UPLOAD_TOOL,
    description: "Put files into a file input (<input type=\"file\">), then submit its form as usual. files are absolute paths of files the person attached to this conversation or files in your own working folder; any other path is refused.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["selector", "files"],
      properties: {
        selector: { type: "string", minLength: 1, description: "The file input: an @eN ref from a snapshot, or a CSS selector." },
        files: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1 }, description: "Absolute paths of the files to put in the input." },
      },
    },
  },
  {
    name: BROWSER_HOVER_TOOL,
    description: "Move the mouse over an element, for menus and tooltips that open on hover.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["selector"],
      properties: { selector: { type: "string", minLength: 1, description: "An @eN ref from a snapshot, or a CSS selector." } },
    },
  },
];
export type RelayedToolSpec = (typeof RELAYED_TOOL_SPECS)[number];
export const RELAYED_TOOLS: ReadonlyMap<string, RelayedToolSpec> = new Map(RELAYED_TOOL_SPECS.map((spec) => [spec.name, spec]));

const POINTER_ACTIONS = new Map<string, PointerAction>([
  ["agent_browser_click", "click"], [BROWSER_HOVER_TOOL, "hover"], ["agent_browser_check", "check"], ["agent_browser_uncheck", "uncheck"],
]);

function defaultPointerOptions(action: PointerAction, args: Record<string, unknown>) {
  return Object.entries(args).every(([key, value]) => key === "selector" || (action === "click" &&
    ((key === "button" && value === "left") || ((key === "human" || key === "newTab") && value === false))));
}

export const PAGE_ACTIONS: ReadonlySet<string> = new Set([
  "agent_browser_click", "agent_browser_fill", "agent_browser_type", "agent_browser_press",
  "agent_browser_check", "agent_browser_uncheck", "agent_browser_select", BROWSER_UPLOAD_TOOL, BROWSER_HOVER_TOOL,
]);

export function actionTarget(request: unknown): unknown {
  const args = (request as { arguments?: Record<string, unknown> } | null)?.arguments;
  if (typeof args?.selector !== "string") return request;
  const selector = agentBrowserSelector(args.selector);
  return { ...request as object, arguments: { ...args, selector } };
}

export async function resolveRemoteRole(tool: string, args: Record<string, unknown>, command: AgentCommand, refs?: RefIndex) {
  const selector = args.selector;
  if (!POINTER_ACTIONS.has(tool) || typeof selector !== "string" || !selector.trim().startsWith("role=")) return;
  const role = parseSelector(selector);
  if (role.engine !== "role") return;
  const answer = await command({ action: "snapshot", compact: true, interactive: true }).catch(() => null);
  const entries = answer?.success && answer.data?.refs;
  if (!entries || typeof entries !== "object") return targetRefusal(null);
  refs?.replace([String(answer.data?.snapshot ?? "")], entries);
  const matches = Object.entries(entries).filter(([key, ref]) => {
    if (!/^e\d+$/u.test(key) || typeof ref?.role !== "string" || ref.role.toLowerCase() !== role.role) return false;
    if (role.name === undefined) return true;
    const name = String(ref.name ?? "");
    return role.partial ? name.toLowerCase().includes(role.name.toLowerCase()) : name === role.name;
  });
  if (matches.length !== 1) return targetRefusal(matches.length, undefined, selector);
  args.selector = "@" + matches[0]![0];
}

export async function prepareTarget(tool: string, args: Record<string, unknown>, command: AgentCommand, url: string | undefined, refs: RefIndex | undefined, label: ReturnType<typeof agentBrowserText>, beforeInput: () => void) {
  const selector = args.selector;
  const field = !!(url && refs && ["agent_browser_fill", "agent_browser_type", "agent_browser_select"].includes(tool));
  const check = targetCheck(tool, args, field);
  const action = POINTER_ACTIONS.get(tool);
  const ref = typeof selector === "string" ? refs?.get(selector) : undefined;
  const fill = tool === "agent_browser_fill" && typeof args.text === "string" &&
    Object.keys(args).every(key => key === "selector" || key === "text") ? { text: args.text } : null;
  const input = fill ?? (action && defaultPointerOptions(action, args) ? action : null);
  if (fill && ref && !url) return targetRefusal(null, "Could not confirm the current page. Take a fresh snapshot before filling the field.");
  if (url && input && typeof selector === "string" && (ref || check?.action === "evaluate")) {
    try {
      const outcome = await verifiedAction(command, url, selector, ref, label, input, beforeInput);
      if (outcome) {
        const data = { [fill ? "filled" : `${action}ed`]: selector, ...(outcome === "dialog" ? { dialogOpened: true } : {}) };
        const warning = typeof outcome === "object" ? outcome.warning : undefined;
        return { content: [{ type: "text", text: JSON.stringify({ success: true, data, error: null, warning }) }] };
      }
    } catch (error) {
      if (error instanceof UnconfirmedInput) throw new TransportError(error.message);
      if (error instanceof DriverError) return targetRefusal(error.code === "ambiguous" ? error.detail?.count : null, error.message);
      if (error instanceof TransportError || (error instanceof Error && [BROWSER_CONTROL_REFUSAL, BROWSER_INTERRUPTED].includes(error.message))) throw error;
      return targetRefusal(null, "The target could not be verified. Take a fresh snapshot before acting.");
    }
  }
  if (!check) return null;
  if (check.action === "hover") beforeInput();
  const answer = await command(check);
  if (field && url && refs && typeof selector === "string" && answer.success && answer.data?.result === "shadow") {
    const bound = await shadowFieldRef(command, url, selector, refs.entries()).catch((error: unknown) => {
      if (error instanceof TransportError) throw error;
      return null;
    });
    if (!bound) return targetRefusal(null, "Could not confirm a unique field in the component. Take a fresh snapshot and use its ref.");
    args.selector = bound;
    return null;
  }
  if (!answer.success || (check.action === "evaluate" && answer.data?.result !== 1)) return targetRefusal(answer.data?.result, answer.error, selector);
  if (check.action === "hover" && url && await nestedHover(command)) return targetRefusal(null, "A nested control would receive the click. Use a more specific ref.");
  return null;
}

export function toolNameOf(params: unknown): string | undefined {
  const name = (params as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : undefined;
}

export function withOmbTools(result: unknown): unknown {
  if (!result || typeof result !== "object" || !Array.isArray((result as { tools?: unknown }).tools)) return result;
  const own = [...RELAYED_TOOL_SPECS, BROWSER_RESTART_TOOL_SPEC];
  const tools = ((result as { tools: unknown[] }).tools).filter((tool) => !own.some((spec) => spec.name === (tool as { name?: unknown } | null)?.name));
  return { ...result, tools: [...tools, ...own] };
}
