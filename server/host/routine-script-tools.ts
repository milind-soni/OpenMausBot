// The tools a routine's script reaches, outside any conversation's turn. Security invariant: every call goes through the
// door the bot's own call goes through, as Skill Burger steps do (../skill-burger/executors.ts): an app call meets the
// connectors gate (grants, scopes, team rules) with a connectors capability, a page step the browser route with the
// bot's browser capability, and a command runs as the bot in its box. The capabilities belong to a turn of the script
// run's own, on a thread no conversation has, opened at its first tool call and revoked when the run ends.
import { SCRIPT_CALLS, answerOf, askOf, textParts } from "../browser/script-tool.ts";
import { SHELL_TIMEOUT_MS, type BrowserStep, type ScriptTools } from "../routine-script.ts";
import type { Routine } from "../routines.ts";
import { createExecutors } from "../skill-burger/executors.ts";
import { publicFetch } from "./routine-script-fetch.ts";
import { scriptThreadId } from "../routine-script-thread.ts";
import { burgerTurn, type BurgerHostDeps } from "../skill-burger/turn-host.ts";

const OUTPUT_BYTES = 256 * 1024;
const BROWSER_STEP_MS = 25_000;
const URL_POLL_MS = 200;
const STOPPED = "The script's run has ended.";
const NO_VM = "A routine script runs commands in the bot's box only: where: \"vm\" needs a conversation's cloud computer. Return { send: { prompt } } to have the bot do it.";

/** The turn one script run works in. */
export interface ScriptRunTurn { botId: string; threadId: string; generation: string }

export interface RoutineScriptToolsDeps {
  port(): number;
  /** Begins the capabilities of a script run's own turn on `threadId`, which no conversation has; its generation. */
  open(botId: string, threadId: string): string;
  /** Ends them, and whatever the turn held (the bot's browser). */
  close(turn: ScriptRunTurn): void;
  mint: BurgerHostDeps["mint"];
  browser: BurgerHostDeps["browser"];
  /** Where the bot's commands start. */
  folder(botId: string): string;
  /** The connected apps' toolkits, to tell which app a tool belongs to (routine-script-runner.ts). */
  toolkits?(): Promise<readonly string[]>;
  /** For tests: in place of the public-only fetch (routine-script-fetch.ts). */
  fetch?: ScriptTools["fetch"];
}

export { scriptThreadId } from "../routine-script-thread.ts";

const rpcId = () => Math.floor(Math.random() * 1e9);
const errorOf = (body: Record<string, unknown>, fallback: string): string => {
  const error = body.error as unknown;
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : fallback;
};

export function createRoutineScriptTools(deps: RoutineScriptToolsDeps): (routine: Routine) => ScriptTools {
  return (routine) => {
    let turn: ScriptRunTurn | null = null;
    let host: ReturnType<typeof burgerTurn> | null = null;
    const opened = () => {
      if (!host) {
        turn = { botId: routine.botId, threadId: scriptThreadId(routine.id), generation: "" };
        turn.generation = deps.open(routine.botId, turn.threadId);
        host = burgerTurn({ port: deps.port, cwd: () => deps.folder(routine.botId), mint: deps.mint, browser: deps.browser, publish: () => {}, mayEditBurgers: () => false }, { ...turn }, undefined);
      }
      return host;
    };
    const executors = () => createExecutors({ botId: routine.botId, cwd: deps.folder(routine.botId), internal: (...args) => opened().internal(...args) });

    let chrome: boolean | undefined;
    const call = async (name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string[]> => {
      // The run has ended: no page step starts after its time is up.
      if (signal.aborted) throw new Error(STOPPED);
      const answer = await opened().internal("browser", "/api/internal/browser/mcp", { jsonrpc: "2.0", id: rpcId(), method: "tools/call", params: { name, arguments: args } }, signal);
      if (!answer.ok) throw new Error(errorOf(answer.body, "the browser isn't available"));
      const result = answer.body.result as { isError?: unknown } | undefined;
      const parts = textParts(result);
      if (result?.isError === true) throw new Error(parts.join("\n") || `${name} failed`);
      return parts;
    };
    const browser: BrowserStep = async (name, args, signal) => {
      if (chrome === undefined) {
        const list = await opened().internal("browser", "/api/internal/browser/mcp", { jsonrpc: "2.0", id: rpcId(), method: "tools/list" }, signal);
        if (!list.ok) throw new Error(errorOf(list.body, "the browser isn't available"));
        const tools = ((list.body.result as { tools?: Array<{ name?: unknown }> } | undefined)?.tools ?? []).map((tool) => tool.name);
        chrome = !tools.includes("agent_browser_get_text");
      }
      const table = chrome ? SCRIPT_CALLS.chrome : SCRIPT_CALLS.agentBrowser;
      const plan = table[name];
      if (!plan) throw new Error(`tools.browser.${name} is not a browser function`);
      let parts: string[] = [];
      for (const step of plan(askOf(name, args, BROWSER_STEP_MS))) {
        if ("urlIncludes" in step) {
          const until = Date.now() + step.timeoutMs;
          for (;;) {
            const url = (await call("agent_browser_get_url", {}, signal))[0]?.trim() ?? "";
            if (url.includes(step.urlIncludes)) { parts = [url]; break; }
            if (Date.now() + URL_POLL_MS > until) throw new Error(`The address never came to contain ${JSON.stringify(step.urlIncludes)}; it is ${url || "unknown"}.`);
            await new Promise((resolve) => setTimeout(resolve, URL_POLL_MS));
            if (signal.aborted) throw new Error(STOPPED);
          }
        } else parts = await call(step.tool, step.args, signal);
      }
      return answerOf(name, parts, chrome);
    };

    return {
      async app({ app, tool, args, account, signal }) {
        const done = await executors().app({ app, tool, args, ...(account ? { account } : {}), signal, maxBytes: OUTPUT_BYTES });
        if (!done.ok) throw new Error(done.error);
        return done.output;
      },
      async shell({ command, cwd, where, signal }) {
        if (where === "vm") throw new Error(NO_VM);
        const deadline = AbortSignal.timeout(SHELL_TIMEOUT_MS);
        const limit = AbortSignal.any([signal, deadline]);
        const done = await executors().shell({ command, ...(cwd ? { cwd } : {}), env: {}, where: "bot", tool: "shell", signal: limit, maxBytes: OUTPUT_BYTES });
        if (deadline.aborted && limit.reason === deadline.reason) return { ok: false, output: `tools.shell timed out after ${SHELL_TIMEOUT_MS} ms` };
        return done.ok ? { ok: true, output: typeof done.output === "string" ? done.output : JSON.stringify(done.output) } : { ok: false, output: done.error };
      },
      browser,
      fetch: (input) => (deps.fetch ?? publicFetch)(input),
      ...(deps.toolkits ? { toolkits: deps.toolkits } : {}),
      close() {
        if (turn) deps.close(turn);
        turn = null; host = null;
      },
    };
  };
}
