// A session whose agent-browser runs next to its Chrome somewhere else: the runner in the Cloud's browser sandbox
// (cloud-browser/runner.ts). Such a session's tool calls, page reads, step pictures, preview frames and saved-login fills
// all go there, one request each, and never to the home's own engine: refs, tabs, console lines and requests live in
// the one agent-browser that saw them. The home's own engine for the session runs only for a person's live view.
// What is not known (no answer, a timeout, a runner still busy with an earlier plan) is said the way the home's own
// engine says it: a TransportError for a tool call, a RelayTimeout for a read, so a lost call is latched as before.
import { RelayTimeout, type RelayAnswer } from "./browser-relay.ts";
import { TransportError } from "./browser-runtime.ts";
import { RunnerRefused, type RunnerClient, type RunnerResult, type RunnerStep } from "./cloud-browser/runner.ts";

/** The session's engine when it runs beside its Chrome elsewhere, else null: the home's own engine. */
export type RemoteOf = (session: string) => RemoteEngine | null;

export interface RemoteEngine {
  /** One MCP tool call; its result as the home's engine would return it. Throws TransportError when whether it ran is unknown. */
  tool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  /** One daemon command, answered as relay() answers. Throws RelayTimeout when whether it ran is unknown. */
  command(body: Record<string, unknown>, timeoutMs: number): Promise<RelayAnswer>;
  /** The same, as a bot's call (an upload, a hover): throws TransportError when whether it ran is unknown. */
  callCommand(body: Record<string, unknown>, timeoutMs: number): Promise<RelayAnswer>;
  /** The page as a JPEG; throws when there is none. */
  screenshot(quality: number, timeoutMs: number): Promise<Buffer>;
  /** fill_login's two engine reads (`get url`, `eval <script>`), answered as inRunningBrowser answers; null for others. */
  loginEngine(args: string[]): Promise<Record<string, unknown> | null>;
  /** A whole plan in one request (browser-plan.ts), each step's result. Throws TransportError when whether it ran is unknown. */
  plan(steps: readonly RunnerStep[], deadlineMs: number): Promise<RunnerResult[]>;
}

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
const UNKNOWN = "The browser did not answer in time.";
/** The runner's own word that the engine beside Chrome exited mid-call: as the home's engine closing its connection. */
const ENGINE_STOPPED = "the browser engine stopped";

/** A step whose outcome is not known: skipped at the deadline, timed out, or the engine beside Chrome stopped mid-call. */
export const lostStep = (result: RunnerResult): boolean => "skipped" in result ? result.skipped === "deadline" : result.timedOut === true || result.error === ENGINE_STOPPED;

/** A tool step's result as the home's engine would give it: its MCP result, a TransportError when unknown, else its error. */
export function stepOutcome(result: RunnerResult): unknown {
  if (lostStep(result) || "skipped" in result) throw new TransportError(UNKNOWN);
  if (!result.ok) throw new Error(result.error || "Browser request failed.");
  return result.value;
}

/** A daemon command's answer in a plan's results, as relay() answers it. */
export function answerOf(value: unknown): RelayAnswer {
  const parsed = record(value);
  const data = record(parsed?.data);
  return {
    success: parsed?.success === true,
    data,
    ...(typeof parsed?.error === "string" ? { error: parsed.error } : {}),
    launched: record(data?.lifecycle)?.launched === true,
  };
}

export function runnerEngine(client: RunnerClient): RemoteEngine {
  /** One step's result; `unknown` builds the error for a plan whose outcome is not known. */
  async function run(steps: readonly RunnerStep[], deadlineMs: number, unknown: (message: string) => Error): Promise<RunnerResult[]> {
    try {
      return await client.plan(steps, { deadlineMs });
    } catch (error) {
      // Refused before anything ran: a plain failure. Unreachable or busy: what ran is not known.
      if (error instanceof RunnerRefused) throw new Error(error.status === 409 ? "The browser is not running. Open the page again." : `The browser refused the request: ${error.message}`);
      throw unknown(UNKNOWN);
    }
  }
  async function one(step: RunnerStep, timeoutMs: number, unknown: (message: string) => Error): Promise<Extract<RunnerResult, { ok: boolean }>> {
    const result = (await run([step], timeoutMs, unknown))[0]!;
    if (lostStep(result) || "skipped" in result) throw unknown(UNKNOWN);
    return result;
  }
  const daemon = async (body: Record<string, unknown>, timeoutMs: number, unknown: (message: string) => Error): Promise<RelayAnswer> => {
    const result = await one({ kind: "command", body, timeoutMs }, timeoutMs, unknown);
    if (!result.ok && result.value === undefined) return { success: false, data: null, error: result.error ?? "The browser could not do that.", launched: false };
    return answerOf(result.value);
  };
  const command = (body: Record<string, unknown>, timeoutMs: number) => daemon(body, timeoutMs, (message) => new RelayTimeout(message));
  return {
    tool: async (name, args, timeoutMs) => stepOutcome(await one({ kind: "tool", name, arguments: args, timeoutMs }, timeoutMs, (message) => new TransportError(message))),
    command,
    callCommand: (body, timeoutMs) => daemon(body, timeoutMs, (message) => new TransportError(message)),
    plan: (steps, deadlineMs) => run(steps, deadlineMs, (message) => new TransportError(message)),
    async screenshot(quality, timeoutMs) {
      let results: RunnerResult[];
      try {
        results = await client.plan([
          { kind: "command", body: { action: "screenshot", format: "jpeg", quality }, timeoutMs },
          { kind: "file", from: 0, if: { step: 0, path: "success" } },
        ], { deadlineMs: timeoutMs });
      } catch {
        throw new Error("the browser did not return a picture in time");
      }
      const file = results[1];
      const base64 = file && "ok" in file && file.ok ? record(file.value)?.base64 : undefined;
      if (typeof base64 !== "string" || !base64) throw new Error("the browser could not be pictured");
      return Buffer.from(base64, "base64");
    },
    async loginEngine(args) {
      const body = args.length === 2 && args[0] === "get" && args[1] === "url" ? { action: "url" }
        : args.length === 2 && args[0] === "eval" ? { action: "evaluate", script: args[1] }
        : null;
      if (!body) return null;
      let answer: RelayAnswer;
      try { answer = await command(body, 15_000); } catch { throw new Error("The browser did not answer. Try again when the bot has finished."); }
      return answer.success && answer.data ? answer.data : null;
    },
  };
}
