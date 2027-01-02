// What a bot is told when a browser call of its own got no answer, and what became of it.
export class TransportError extends Error {}
export const BROWSER_CONTROL_REFUSAL = "Browser tools are paused while a person controls this browser. Wait for them to hand control back; do not try another browser or execution tool.";
export const BROWSER_RESTART_TOOL = "restart_browser";
export const BROWSER_INTERRUPTED = `The browser engine is stuck. Press Restart in the Browser panel, or call ${BROWSER_RESTART_TOOL}, before using browser tools again.`;
const RESTART_COST = "a restart closes every tab and loses page state such as form input";

type ToolText = { isError?: true; content: Array<{ type: "text"; text: string }> };
const failed = (text: string): ToolText => ({ isError: true, content: [{ type: "text", text }] });

export const stuckBrowserToolError = (): ToolText => failed(BROWSER_INTERRUPTED);

export const lostCallToolError = (call: string): ToolText =>
  failed(`The browser did not answer this ${call} call. It may still be running, or it may already have taken effect. Do not repeat it yet: your next browser call first waits for the browser, then tells you where the page is. Call ${BROWSER_RESTART_TOOL} only if the browser stays busy, because ${RESTART_COST}.`);

export const stillBusyToolError = (call: string): ToolText =>
  failed(`The browser is still busy with an earlier ${call} call that did not answer. This call did not run. Try again in a moment. If the browser stays busy, call ${BROWSER_RESTART_TOOL}; ${RESTART_COST}.`);

/** A call that was still running when the bot restarted its browser. */
export const restartedUnderToolError = (call: string): ToolText =>
  failed(`The browser was restarted while this ${call} call ran, so it may or may not have taken effect. Open the page you need again and check before you repeat it.`);

export const recoveredResult = (call: string, url: string): ToolText => ({
  content: [{ type: "text", text: `The browser answers again: the earlier ${call} call that did not answer has ended, and it may have taken effect. This call did not run. The current page is ${url || "unknown"}. Check the page before you repeat the earlier action, then call again what you need.` }],
});
