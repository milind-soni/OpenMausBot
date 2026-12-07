// The runner next to a bot's Chrome in the Cloud's browser sandbox (MausBot Cloud's launch starts it beside the door):
// agent-browser running in the sandbox itself, which takes a whole plan of daemon commands and tool calls in ONE request
// through the provider's relay and answers every step's result at once. A bot's action then costs one relay round trip
// instead of dozens of DevTools messages through the door (measured on the provider: a click 65 ms against 1,341 ms).
// Used only behind its operator lever, only when the launch said it is ready and its hello names the protocol and the
// agent-browser version this home speaks. Anything less leaves the session on the door, exactly as before.
import { AGENT_BROWSER_VERSION } from "../browser-engine-release.ts";

/** The port the runner listens on, on the sandbox's loopback only, beside the door's. */
export const RUNNER_PORT = 39232;
/** The plan format this home speaks; a runner answering another is not used. */
export const RUNNER_PROTOCOL = 1;
/** Steps in one plan, and how long one may take, as the runner allows. */
export const RUNNER_MAX_STEPS = 64;
export const RUNNER_MAX_DEADLINE_MS = 120_000;
const HELLO_MS = 4_000;
/** The whole check at an open (the relay's host call and the hello): past it the session uses the door, well inside the
 * open's own deadline. */
export const RUNNER_OPEN_MS = 5_000;
/** Time for the relay itself on top of a plan's own deadline. */
const TRIP_MS = 10_000;

/** The operator lever, off by default while the runner is new: OMB_CLOUD_BROWSER_RUNNER=on lets sessions use it. */
export const cloudBrowserRunnerLever = (env: NodeJS.ProcessEnv = process.env): boolean => env.OMB_CLOUD_BROWSER_RUNNER?.trim() === "on";

/** What the launch says of the runner: running, being fetched in the background (this session uses the door), or nothing
 * (an Admin from before the runner). */
export type RunnerState = "ready" | "installing" | null;
export const runnerStateOf = (raw: unknown): RunnerState => (raw === "ready" || raw === "installing" ? raw : null);

/** Runs only when an earlier step's value (at `path`, else its ok) equals `equals` (true by default), or differs with `not`. */
export interface RunnerCondition { step: number; path?: string; equals?: unknown; not?: boolean }
interface StepBase { if?: RunnerCondition; group?: string; timeoutMs?: number }
export type RunnerStep =
  | StepBase & { kind: "command"; body: Record<string, unknown> }
  | StepBase & { kind: "tool"; name: string; arguments: Record<string, unknown> }
  /** The bytes of the screenshot an earlier command step wrote (its `data.path`), read and removed in the sandbox. */
  | StepBase & { kind: "file"; from: number };

export type RunnerResult =
  | { ok: boolean; at: number; ms: number; value?: unknown; error?: string; timedOut?: boolean }
  | { skipped: "deadline" | "group" | "if"; at: number };

/** The runner did not answer (the relay, the network, or past the deadline): whether the plan ran is not known. */
export class RunnerUnreachable extends Error {}
/** Another plan of this profile is still running in the runner: nothing of this one ran. */
export class RunnerBusy extends Error {}
/** The runner refused this plan before running any of it (its secret, its Chrome not running, a bad plan). */
export class RunnerRefused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface RunnerClient {
  /** The runner's word on itself, or null when it does not answer as one. */
  hello(): Promise<{ protocol: number; agentBrowser: string } | null>;
  /** Runs the steps in order in the sandbox and answers each one's result. Throws RunnerUnreachable, RunnerBusy or RunnerRefused. */
  plan(steps: readonly RunnerStep[], options?: { deadlineMs?: number; signal?: AbortSignal }): Promise<RunnerResult[]>;
}

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);

function resultOf(raw: unknown): RunnerResult | null {
  const one = record(raw);
  if (!one || typeof one.at !== "number") return null;
  if (one.skipped === "deadline" || one.skipped === "group" || one.skipped === "if") return { skipped: one.skipped, at: one.at };
  if (typeof one.ok !== "boolean") return null;
  return {
    ok: one.ok, at: one.at, ms: typeof one.ms === "number" ? one.ms : 0,
    ...("value" in one ? { value: one.value } : {}),
    ...(typeof one.error === "string" ? { error: one.error } : {}),
    ...(one.timedOut === true ? { timedOut: true } : {}),
  };
}

/** `url`: the relay's protected URL for the runner's port (with its `_token`); `key`/`secret`: this open's door secret,
 * which the runner checks as the door does. Requests share the process's kept-alive connections to the relay. */
export function runnerClient(url: URL, key: string, secret: string, fetchImpl: typeof fetch = fetch): RunnerClient {
  const token = url.searchParams.get("_token");
  const base = `${url.origin}/${key}/${secret}`;
  // The relay takes its token from an API client as this cookie; `?_token=` answers with a redirect.
  const headers: Record<string, string> = token ? { Cookie: `_port_auth=${token}` } : {};
  return {
    async hello() {
      try {
        const answer = await fetchImpl(`${base}/hello`, { headers, redirect: "manual", signal: AbortSignal.timeout(HELLO_MS) });
        const body = record(await answer.json().catch(() => null));
        if (answer.status !== 200 || !body || typeof body.protocol !== "number" || typeof body.agentBrowser !== "string") return null;
        return { protocol: body.protocol, agentBrowser: body.agentBrowser };
      } catch {
        return null;
      }
    },
    async plan(steps, options = {}) {
      if (steps.length === 0) return [];
      if (steps.length > RUNNER_MAX_STEPS) throw new RunnerRefused(400, "too many steps in one plan");
      const deadlineMs = Math.max(1, Math.min(options.deadlineMs ?? 30_000, RUNNER_MAX_DEADLINE_MS));
      const signal = AbortSignal.any([AbortSignal.timeout(deadlineMs + TRIP_MS), ...(options.signal ? [options.signal] : [])]);
      let answer: Response;
      let body: Record<string, unknown> | null;
      try {
        answer = await fetchImpl(`${base}/plan`, {
          method: "POST", redirect: "manual", signal,
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ steps, deadlineMs }),
        });
        body = record(await answer.json());
      } catch (error) {
        throw new RunnerUnreachable(error instanceof Error ? error.message : String(error));
      }
      // 409 is also the runner's word that this profile's Chrome is not running: only "busy" is an earlier plan.
      if (answer.status === 409 && body?.error === "busy") throw new RunnerBusy("the browser is still running an earlier action");
      if (answer.status !== 200) {
        // The relay's own failures (its edge, the sandbox gone) leave it unknown whether the runner got the plan.
        if (answer.status >= 500 || !body || typeof body.error !== "string") throw new RunnerUnreachable(`the runner answered ${answer.status}`);
        throw new RunnerRefused(answer.status, body.error);
      }
      const results = Array.isArray(body?.results) ? body.results.map(resultOf) : null;
      if (!results || results.length !== steps.length || results.some((one) => one === null)) throw new RunnerUnreachable("the runner's answer was not a plan's results");
      return results as RunnerResult[];
    },
  };
}

/** Why a session does not use the runner, for the log; null when it does. */
export type RunnerSkip = "lever" | "not-ready" | "no-route" | "no-answer" | "protocol" | "version" | "slow";

/** The runner's client for this open when it may be used: its hello names this protocol and the home's agent-browser
 * (refs and results are that version's). Never throws: anything else keeps the session on the door. */
export function openRunner(relay: Promise<string | null>, dial: (raw: string) => URL | null, key: string, secret: string, options: { fetchImpl?: typeof fetch; withinMs?: number } = {}): Promise<{ client: RunnerClient } | { skip: RunnerSkip }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<{ skip: RunnerSkip }>((resolve) => {
    timer = setTimeout(() => resolve({ skip: "slow" }), options.withinMs ?? RUNNER_OPEN_MS);
    timer.unref?.();
  });
  return Promise.race([checkRunner(relay, dial, key, secret, options.fetchImpl ?? fetch), slow]).finally(() => clearTimeout(timer));
}

async function checkRunner(relay: Promise<string | null>, dial: (raw: string) => URL | null, key: string, secret: string, fetchImpl: typeof fetch): Promise<{ client: RunnerClient } | { skip: RunnerSkip }> {
  const raw = await relay.catch(() => null);
  const url = raw ? dial(raw) : null;
  if (!url) return { skip: "no-route" };
  const client = runnerClient(url, key, secret, fetchImpl);
  const said = await client.hello();
  if (!said) return { skip: "no-answer" };
  if (said.protocol !== RUNNER_PROTOCOL) return { skip: "protocol" };
  if (said.agentBrowser !== AGENT_BROWSER_VERSION) return { skip: "version" };
  return { client };
}
